import com.sun.jdi.*;
import com.sun.jdi.connect.*;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.jar.JarFile;
import java.util.*;
import java.util.concurrent.atomic.AtomicLong;

/** A small, dependency-free line protocol controller for an already listening JDWP VM. */
public final class Jdi {

  static final int MAX_ITEMS = 200,
    MAX_STRING = 4096,
    MAX_TRACE_FRAMES = 24,
    MAX_TRACE_EVENTS = 200;
  static VirtualMachine vm;
  static EventRequestManager erm;
  static final Object lock = new Object();
  static volatile boolean closed;
  static volatile EventSet stoppedSet;
  static volatile ThreadReference stoppedThread;
  static volatile Hit hit;
  static volatile Write write;
  static long stopId;
  static String exceptionType;
  static boolean caught;
  static final AtomicLong ids = new AtomicLong();
  static final LinkedHashMap<String, Spec> specs = new LinkedHashMap<>();
  static final ArrayDeque<String> traceEvents = new ArrayDeque<>();
  static boolean traceOverflow, tracePaused;

  record Hit(String thread, String className, String method, int line, String source, String reason) {}
  record Write(String className, String field, String before, String after, String object) {}

  static final class Spec {

    final String id, kind, className, method, field;
    final Integer line;
    final boolean trace;
    final List<EventRequest> requests = new ArrayList<>();
    ClassPrepareRequest prepare;
    String failure;

    Spec(String kind, String className, String method, String field, Integer line, boolean trace) {
      this.id = Long.toString(ids.incrementAndGet());
      this.kind = kind;
      this.className = className;
      this.method = method;
      this.field = field;
      this.line = line;
      this.trace = trace;
    }
  }

  public static void main(String[] args) throws Exception {
    if (args.length % 2 != 1) {
      System.err.println("usage: java --add-modules jdk.jdi Jdi.java PORT");
      System.exit(2);
    }
    try {
      for (int i = 1; i < args.length; i += 2) archives.add(new Archive(Path.of(args[i]), Path.of(args[i+1])));
      attach(args[0]);
      out("{\"ready\":true}");
      Thread events = new Thread(Jdi::events, "jdi-events");
      events.setDaemon(true);
      events.start();
      try (BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
        String line;
        while ((line = in.readLine()) != null) {
          try {
            out(command(decode(line)));
          } catch (Throwable t) {
            out(error(t));
          }
        }
      }
    } finally {
      close();
    }
  }

  static void attach(String port) throws Exception {
    AttachingConnector socket = null;
    for (AttachingConnector c : Bootstrap.virtualMachineManager().attachingConnectors())
      if (c.name().equals("com.sun.jdi.SocketAttach")) {
        socket = c;
        break;
      }
    if (socket == null) throw new IllegalStateException("SocketAttach connector unavailable");
    Map<String, Connector.Argument> a = socket.defaultArguments();
    a.get("hostname").setValue("127.0.0.1");
    a.get("port").setValue(port);
    vm = socket.attach(a);
    erm = vm.eventRequestManager();
  }

  static Map<String, String> decode(String line) {
    Map<String, String> result = new LinkedHashMap<>();
    Base64.Decoder decoder = Base64.getUrlDecoder();
    if (line.isEmpty()) return result;
    for (String part : line.split("\\t", -1)) {
      int i = part.indexOf('=');
      if (i < 1) throw new IllegalArgumentException("invalid command field");
      String raw = part.substring(i + 1),
        padded = raw + "=".repeat((4 - (raw.length() % 4)) % 4);
      result.put(part.substring(0, i), new String(decoder.decode(padded), StandardCharsets.UTF_8));
    }
    return result;
  }

  static String command(Map<String, String> p) throws Exception {
    String action = required(p, "action");
    if (Boolean.parseBoolean(p.getOrDefault("trace", "false")) &&
        !action.equals("line") && !action.equals("method") && !action.equals("watch"))
      throw new IllegalArgumentException("trace is supported only for line, method, and watch");
    synchronized (lock) {
      return switch (action) {
        case "status" -> status(false, false, false, false);
        case "threads" -> status(true, false, false, false);
        case "stack", "locals" -> status(
          false,
          action.equals("stack"),
          action.equals("locals"),
          false,
          null,
          p.get("thread"),
          integer(p, "frame", 0)
        );
        case "fields" -> status(
          false,
          false,
          false,
          true,
          p.get("object"),
          p.get("thread"),
          integer(p, "frame", 0)
        );
        case "line", "method", "exception", "watch" -> add(action, p);
        case "clear" -> clear(p.get("id"));
        case "drain" -> drain(p.get("slotToken"));
        case "into", "over", "out" -> step(action, p);
        case "resume" -> resume();
        case "reload" -> reload();
        default -> throw new IllegalArgumentException("unknown action: " + action);
      };
    }
  }

  record Archive(Path installed, Path built) {}
  static final List<Archive> archives = new ArrayList<>();
  static Map<String, String> base;
  static Map<String, String> applied;

  static Map<String, String> fingerprint(boolean installed) throws Exception {
    Map<String, String> entries = new TreeMap<>();
    MessageDigest digest = MessageDigest.getInstance("SHA-256");
    byte[] buffer = new byte[65536];
    for (int i = 0; i < archives.size(); i++) {
      Archive archive = archives.get(i);
      try (JarFile jar = new JarFile((installed ? archive.installed : archive.built).toFile())) {
        var files = jar.entries();
        while (files.hasMoreElements()) {
          var file = files.nextElement();
          if (file.isDirectory()) continue;
          try (var stream = jar.getInputStream(file)) {
            for (int n; (n = stream.read(buffer)) != -1;) digest.update(buffer, 0, n);
          }
          if (entries.put(i + ":" + file.getName(), HexFormat.of().formatHex(digest.digest())) != null)
            throw new IOException("Duplicate entry in " + archive.built);
        }
      }
    }
    return entries;
  }

  static String hash(Path path) throws Exception {
    MessageDigest digest = MessageDigest.getInstance("SHA-256");
    byte[] buffer = new byte[65536];
    try (var stream = Files.newInputStream(path)) {
      for (int n; (n = stream.read(buffer)) != -1;) digest.update(buffer, 0, n);
    }
    return HexFormat.of().formatHex(digest.digest());
  }

  static boolean resourceApplied(String id, String file, String wanted) throws Exception {
    int split = id.indexOf(':');
    var archive = archives.get(Integer.parseInt(id.substring(0, split)));
    Path root = archive.installed.getParent().getParent()
      .resolve("resourcepacks").resolve("mchd-iteration").toAbsolutePath().normalize();
    Path overlaid = root.resolve(file).normalize();
    if (!overlaid.startsWith(root)) throw new IOException("Invalid resource path: " + file);
    if (Objects.equals(wanted, base.get(id))) return !Files.exists(overlaid);
    return wanted != null && Files.isRegularFile(overlaid) && wanted.equals(hash(overlaid));
  }

  static String reload() throws Exception {
    if (archives.isEmpty()) throw new IllegalStateException("Reload requires explicit runtime.options.mods");
    if (hit != null || !specs.isEmpty() || !erm.stepRequests().isEmpty())
      throw new IllegalStateException("Clear breakpoints and resume before reloading");
    if (applied == null) {
      base = fingerprint(true);
      applied = base;
    }
    var next = fingerprint(false);
    Map<ReferenceType, byte[]> changes = new LinkedHashMap<>();
    var names = new StringJoiner(",","[","]");
    var ids = new TreeSet<String>();
    ids.addAll(applied.keySet());
    ids.addAll(next.keySet());
    for (String id : ids) {
      String wanted = next.get(id);
      if (Objects.equals(wanted, applied.get(id))) continue;
      int split = id.indexOf(':');
      String file = id.substring(split + 1);
      if (file.startsWith("assets/")) {
        String lower = file.toLowerCase(Locale.ROOT);
        if (lower.contains("mixin") || lower.contains("refmap"))
          throw new IllegalStateException(file + " changed; restart required");
        if (!resourceApplied(id, file, wanted))
          throw new IllegalStateException(file + " is not active in mchd-iteration; restart required");
        continue;
      }
      if (wanted == null || applied.get(id) == null || !file.endsWith(".class") ||
          file.startsWith("META-INF/") || file.toLowerCase(Locale.ROOT).contains("mixin"))
        throw new IllegalStateException(file + " changed; restart required");
      String name = file.substring(0, file.length() - 6).replace('/', '.');
      var types = vm.classesByName(name);
      if (types.size() != 1 || !types.getFirst().isPrepared()) throw new IllegalStateException(name + " not uniquely loaded; restart required");
      var archive = archives.get(Integer.parseInt(id.substring(0,split)));
      try (JarFile jar = new JarFile(archive.built.toFile()); var in = jar.getInputStream(jar.getJarEntry(file))) {
        var bytes = in.readAllBytes();
        if (!HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)).equals(wanted))
          throw new IOException("JAR changed during reload");
        if (changes.put(types.getFirst(),bytes) != null) throw new IOException("Duplicate class: " + name);
      }
      names.add(q(name));
    }
    if (!changes.isEmpty()) {
      if (!vm.canRedefineClasses()) throw new IllegalStateException("VM does not support HotSwap");
      // JDI either applies the entire batch or leaves the previous definitions intact.
      vm.redefineClasses(changes);
    }
    applied = next;
    return "{\"paused\":false,\"breakpoints\":[],\"reloaded\":" + names + "}";
  }

  static String add(String kind, Map<String, String> p) throws Exception {
    String cn = p.get("className"),
      method = p.get("method"),
      field = p.get("field");
    Integer line = p.containsKey("line") ? integer(p, "line", -1) : null;
    boolean trace = Boolean.parseBoolean(p.getOrDefault("trace", "false"));
    if (kind.equals("line") && (cn == null || line == null || line < 0)) throw new IllegalArgumentException(
      "line requires className and line"
    );
    if (kind.equals("method") && (cn == null || method == null)) throw new IllegalArgumentException(
      "method requires className and method"
    );
    if (kind.equals("watch") && (cn == null || field == null)) throw new IllegalArgumentException(
      "watch requires className and field"
    );
    if (trace && !kind.equals("line") && !kind.equals("method") && !kind.equals("watch"))
      throw new IllegalArgumentException("trace is supported only for line, method, and watch");
    if (kind.equals("watch") && !vm.canWatchFieldModification())
      throw new IllegalStateException("VM does not support field modification watchpoints");
    if (specs.size() >= MAX_ITEMS) throw new IllegalStateException("Too many breakpoints");
    Spec s = new Spec(kind, cn, method, field, line, trace);
    specs.put(s.id, s);
    try {
      if (kind.equals("exception")) installException(s);
      else installLoaded(s);
    } catch (Exception e) {
      specs.remove(s.id);
      remove(s);
      throw e;
    }
    return status(false, false, false, false);
  }

  static void installLoaded(Spec s) throws Exception {
    boolean installed = false;
    for (ReferenceType t : vm.classesByName(s.className)) {
      install(s, t);
      installed = true;
    }
    if (!installed) {
      ClassPrepareRequest r = erm.createClassPrepareRequest();
      r.addClassFilter(s.className);
      r.setSuspendPolicy(EventRequest.SUSPEND_ALL);
      r.putProperty("spec", s.id);
      r.enable();
      s.prepare = r;
    }
  }

  static void install(Spec s, ReferenceType type) throws Exception {
    if (s.kind.equals("watch")) {
      Field field = type.fieldByName(s.field);
      if (field == null) throw new IllegalArgumentException(
        "No field " + s.field + " on " + s.className
      );
      ModificationWatchpointRequest request = erm.createModificationWatchpointRequest(field);
      bind(s, request);
      if (!s.trace || !tracePaused) request.enable();
    } else if (s.kind.equals("line")) {
      List<Location> locations = type.locationsOfLine(s.line);
      if (locations.isEmpty()) throw new IllegalArgumentException("No executable code on line " + s.line);
      for (Location l : locations) installLocation(s, l);
    } else {
      // A MethodEntryRequest would suspend the entire game on unrelated calls.
      int before = s.requests.size();
      for (Method method : type.methodsByName(s.method)) {
        if (!method.isNative() && !method.isAbstract()) installLocation(s, method.location());
      }
      if (s.requests.size() == before) throw new IllegalArgumentException("No executable method " + s.method);
    }
  }

  static void installLocation(Spec s, Location location) {
    BreakpointRequest request = erm.createBreakpointRequest(location);
    bind(s, request);
    if (!s.trace || !tracePaused) request.enable();
  }

  static void installException(Spec s) {
    if (s.className == null) {
      ExceptionRequest r = erm.createExceptionRequest(null, true, true);
      bind(s, r);
      r.enable();
      return;
    }
    boolean installed = false;
    for (ReferenceType t : vm.classesByName(s.className))
      if (t instanceof ClassType c) {
        ExceptionRequest r = erm.createExceptionRequest(c, true, true);
        bind(s, r);
        r.enable();
        installed = true;
      }
    if (!installed) {
      ClassPrepareRequest r = erm.createClassPrepareRequest();
      r.addClassFilter(s.className);
      r.setSuspendPolicy(EventRequest.SUSPEND_ALL);
      r.putProperty("spec", s.id);
      r.enable();
      s.prepare = r;
    }
  }

  static void bind(Spec s, EventRequest r) {
    r.setSuspendPolicy(EventRequest.SUSPEND_ALL);
    r.putProperty("spec", s.id);
    s.requests.add(r);
  }

  static String clear(String id) {
    if (id == null || id.isEmpty()) {
      for (Spec s : new ArrayList<>(specs.values())) remove(s);
      specs.clear();
    } else {
      Spec s = specs.remove(id);
      if (s == null) throw new IllegalArgumentException("unknown breakpoint id");
      remove(s);
    }
    return status(false, false, false, false);
  }

  static void remove(Spec s) {
    for (EventRequest r : s.requests) erm.deleteEventRequest(r);
    if (s.prepare != null) try {
      erm.deleteEventRequest(s.prepare);
    } catch (RuntimeException ignored) {}
  }

  static String step(String action, Map<String, String> p) {
    requirePaused();
    ThreadReference thread = thread(p.get("thread"));
    for (StepRequest old : new ArrayList<>(erm.stepRequests()))
      if (old.thread().equals(thread)) erm.deleteEventRequest(old);
    int depth = action.equals("into")
      ? StepRequest.STEP_INTO
      : action.equals("over")
        ? StepRequest.STEP_OVER
        : StepRequest.STEP_OUT;
    StepRequest r = erm.createStepRequest(thread, StepRequest.STEP_LINE, depth);
    r.addCountFilter(1);
    r.setSuspendPolicy(EventRequest.SUSPEND_ALL);
    r.putProperty("step", action);
    r.enable();
    return resume();
  }

  static String resume() {
    EventSet set = stoppedSet;
    stoppedSet = null;
    stoppedThread = null;
    hit = null;
    write = null;
    objects.clear();
    if (set != null) set.resume();
    return status(false, false, false, false);
  }

  static String slotObject(String token) {
    for (ReferenceType type : vm.classesByName("dev.mchd.bridge.SlotComponents")) {
      if (!(type.getValue(type.fieldByName("latest")) instanceof ObjectReference snapshot)) continue;
      ReferenceType layout = snapshot.referenceType();
      StringReference id = (StringReference) snapshot.getValue(layout.fieldByName("token"));
      if (!token.equals(id.value())) continue;
      ObjectReference weak = (ObjectReference) snapshot.getValue(layout.fieldByName("stack"));
      if (weak == null) return "null"; // Empty slots share a singleton; never match its writes.
      ObjectReference stack = (ObjectReference) weak.getValue(weak.referenceType().fieldByName("referent"));
      if (stack == null) throw new IllegalStateException("Sampled stack was collected before drain");
      return q(Long.toString(stack.uniqueID()));
    }
    throw new IllegalStateException("Slot observation superseded or bridge incompatible");
  }

  static String drain(String token) {
    StringBuilder b = new StringBuilder("{");
    if (token != null) b.append("\"slotObject\":").append(slotObject(token)).append(',');
    b.append("\"events\":[");
    int n = 0;
    while (!traceEvents.isEmpty()) {
      if (n++ > 0) b.append(',');
      b.append(traceEvents.removeFirst());
    }
    boolean overflow = traceOverflow;
    traceOverflow = false;
    resumeTraceRequests();
    overflow |= traceOverflow;
    traceOverflow = false;
    return b.append("],\"overflow\":").append(overflow).append('}').toString();
  }

  static void pauseTraceRequests() {
    if (tracePaused) return;
    tracePaused = true;
    for (Spec spec : specs.values()) {
      if (!spec.trace) continue;
      for (Iterator<EventRequest> requests = spec.requests.iterator(); requests.hasNext();) {
        EventRequest request = requests.next();
        try {
          if (request.isEnabled()) request.disable();
        } catch (RuntimeException ignored) {
          try {
            erm.deleteEventRequest(request);
          } catch (RuntimeException alsoIgnored) {}
          requests.remove();
        }
      }
    }
  }

  static void resumeTraceRequests() {
    if (!tracePaused) return;
    tracePaused = false;
    for (Spec spec : specs.values()) {
      if (!spec.trace) continue;
      for (Iterator<EventRequest> requests = spec.requests.iterator(); requests.hasNext();) {
        EventRequest request = requests.next();
        try {
          if (!request.isEnabled()) request.enable();
        } catch (RuntimeException ignored) {
          requests.remove();
          traceOverflow = true;
        }
      }
    }
  }

  static void events() {
    try {
      while (!closed) {
        EventSet set = vm.eventQueue().remove();
        LocatableEvent chosen = null;
        String reason = null;
        synchronized (lock) {
          for (Event e : set) {
            if (e instanceof VMDisconnectEvent || e instanceof VMDeathEvent) {
              closed = true;
              continue;
            }
            if (e instanceof ClassPrepareEvent cp) {
              prepare(cp);
              continue;
            }
            if (!(e instanceof LocatableEvent le)) continue;
            String id = (String) e.request().getProperty("spec");
            Spec spec = id == null ? null : specs.get(id);
            if (id != null && spec == null) continue;
            if (spec != null && spec.trace) {
              capture(le, spec);
              continue;
            }
            if (chosen == null) {
              chosen = le;
              reason = spec == null ? "step" : spec.kind;
            }
          }
          if (chosen == null) {
            set.resume();
            continue;
          }
          Location l = chosen.location();
          String source = source(l);
          for (StepRequest step : new ArrayList<>(erm.stepRequests())) erm.deleteEventRequest(step);
          stopId++;
          hit = new Hit(
            Long.toString(chosen.thread().uniqueID()),
            l.declaringType().name(),
            l.method().name(),
            l.lineNumber(),
            source,
            reason
          );
          write = chosen instanceof ModificationWatchpointEvent changed ? write(changed, false) : null;
          stoppedSet = set;
          stoppedThread = chosen.thread();
          exceptionType = null;
          if (chosen instanceof ExceptionEvent thrown) {
            exceptionType = thrown.exception().referenceType().name();
            caught = thrown.catchLocation() != null;
          }
          out(stopEvent(hit));
        }
      }
    } catch (InterruptedException | VMDisconnectedException ignored) {
      closed = true;
    } catch (Throwable t) {
      t.printStackTrace();
      close();
      System.exit(1);
    }
  }

  static void capture(LocatableEvent event, Spec spec) {
    if (tracePaused) {
      traceOverflow = true;
      return;
    }
    if (traceEvents.size() >= MAX_TRACE_EVENTS) {
      traceOverflow = true;
      pauseTraceRequests();
      return;
    }
    try {
      Location l = event.location();
      Hit captured = new Hit(
        Long.toString(event.thread().uniqueID()),
        l.declaringType().name(),
        l.method().name(),
        l.lineNumber(),
        source(l),
        spec.kind
      );
      Write changed = event instanceof ModificationWatchpointEvent watched ? write(watched, true) : null;
      StringBuilder b = new StringBuilder("{\"id\":")
        .append(q(Long.toString(ids.incrementAndGet())))
        .append(",\"hit\":")
        .append(hitJson(captured));
      if (changed != null) b.append(",\"write\":").append(writeJson(changed));
      if (!appendCapturedStack(b, event.thread())) {
        traceOverflow = true;
        pauseTraceRequests();
      }
      StringBuilder clock = new StringBuilder();
      try {
        appendClock(clock);
        b.append(clock);
      } catch (RuntimeException ignored) {}
      b.append('}');
      traceEvents.addLast(b.toString());
    } catch (RuntimeException ignored) {
      traceOverflow = true;
      pauseTraceRequests();
    }
  }

  static String source(Location location) {
    try {
      return location.sourcePath();
    } catch (AbsentInformationException ignored) {
      return null;
    }
  }

  static Write write(ModificationWatchpointEvent event, boolean automatic) {
    ObjectReference object = event.object();
    if (object != null && !automatic) remember(object);
    return new Write(
      event.field().declaringType().name(),
      event.field().name(),
      capturedValue(event.valueCurrent(), automatic),
      capturedValue(event.valueToBe(), automatic),
      object == null ? null : Long.toString(object.uniqueID())
    );
  }

  static String capturedValue(Value value, boolean automatic) {
    if (automatic && value instanceof StringReference) return "<redacted:string>";
    return Jdi.value(value);
  }

  static void prepare(ClassPrepareEvent e) {
    String id = (String) e.request().getProperty("spec");
    Spec s = specs.get(id);
    if (s == null) return;
    try {
      if (s.kind.equals("exception")) {
        if (e.referenceType() instanceof ClassType c) {
          ExceptionRequest r = erm.createExceptionRequest(c, true, true);
          bind(s, r);
          r.enable();
        }
      } else install(s, e.referenceType());
      if (s.prepare != null) {
        erm.deleteEventRequest(s.prepare);
        s.prepare = null;
      }
    } catch (Exception ex) {
      s.failure = message(ex);
    }
  }

  static String status(boolean threads, boolean stack, boolean locals, boolean fields) {
    return status(threads, stack, locals, fields, null, null, 0);
  }

  static String status(
    boolean threads,
    boolean stack,
    boolean locals,
    boolean fields,
    String object,
    String threadId,
    int frame
  ) {
    StringBuilder b = new StringBuilder("{\"paused\":").append(stoppedSet != null);
    if (hit != null) b.append(",\"stopId\":").append(stopId).append(",\"hit\":").append(hitJson(hit));
    if (write != null) b.append(",\"write\":").append(writeJson(write));
    if (hit != null && exceptionType != null) b.append(",\"exceptionType\":")
      .append(q(exceptionType))
      .append(",\"caught\":")
      .append(caught);
    b.append(",\"breakpoints\":[");
    int n = 0;
    for (Spec s : specs.values()) {
      if (n >= MAX_ITEMS) break;
      if (n++ > 0) b.append(',');
      b.append(specJson(s));
    }
    b.append(']');
    if (threads) appendThreads(b);
    if (stack) appendStack(b, thread(threadId));
    if (locals) appendLocals(b, thread(threadId), frame);
    if (fields) appendFields(b, object, thread(threadId), frame);
    if (hit != null) appendClock(b);
    return b.append('}').toString();
  }

  static void appendThreads(StringBuilder b) {
    b.append(",\"threads\":[");
    int n = 0;
    for (ThreadReference t : vm.allThreads()) {
      if (n >= MAX_ITEMS) break;
      if (n++ > 0) b.append(',');
      b.append("{\"id\":")
        .append(q(Long.toString(t.uniqueID())))
        .append(",\"name\":")
        .append(q(trim(t.name())))
        .append('}');
    }
    b.append(']');
  }

  static void appendStack(StringBuilder b, ThreadReference t) {
    requirePaused();
    b.append(",\"stack\":[");
    int n = 0;
    try {
      for (StackFrame f : t.frames()) {
        if (n >= MAX_ITEMS) break;
        if (n++ > 0) b.append(',');
        Location l = f.location();
        b.append("{\"className\":")
          .append(q(l.declaringType().name()))
          .append(",\"method\":")
          .append(q(l.method().name()))
          .append(",\"line\":")
          .append(l.lineNumber());
        try {
          String source = l.sourcePath();
          b.append(",\"source\":").append(q(source));
        } catch (AbsentInformationException ignored) {}
        b.append('}');
      }
    } catch (IncompatibleThreadStateException e) {
      throw new IllegalStateException("thread is not suspended");
    }
    b.append(']');
  }

  static boolean appendCapturedStack(StringBuilder b, ThreadReference thread) {
    b.append(",\"stack\":[");
    boolean complete = true;
    try {
      int n = 0;
      int count = Math.min(MAX_TRACE_FRAMES, thread.frameCount());
      for (StackFrame frame : thread.frames(0, count)) {
        if (n++ > 0) b.append(',');
        Location location = frame.location();
        b.append("{\"className\":")
          .append(q(location.declaringType().name()))
          .append(",\"method\":")
          .append(q(location.method().name()))
          .append(",\"line\":")
          .append(location.lineNumber());
        String source = source(location);
        if (source != null) b.append(",\"source\":").append(q(source));
        b.append('}');
      }
    } catch (IncompatibleThreadStateException ignored) {
      complete = false;
    }
    b.append(']');
    return complete;
  }

  static void appendLocals(StringBuilder b, ThreadReference t, int index) {
    requirePaused();
    b.append(",\"locals\":[");
    try {
      StackFrame f = frame(t, index);
      int n = 0;
      for (LocalVariable v : f.visibleVariables()) {
        if (n++ >= MAX_ITEMS) break;
        if (n > 1) b.append(',');
        namedValue(b, v.name(), f.getValue(v));
      }
    } catch (AbsentInformationException e) {
    } catch (IncompatibleThreadStateException e) {
      throw new IllegalStateException("thread is not suspended");
    }
    b.append(']');
  }

  static void appendFields(StringBuilder b, String object, ThreadReference t, int index) {
    requirePaused();
    Value target;
    try {
      if (object != null) target = object(Long.parseLong(object));
      else {
        StackFrame f = frame(t, index);
        target = f.thisObject();
        if (target == null) throw new IllegalArgumentException("frame has no this object");
      }
      if (!(target instanceof ObjectReference o)) throw new IllegalArgumentException("object not found");
      b.append(",\"fields\":[");
      int n = 0;
      for (Field field : o.referenceType().allFields()) {
        if (n++ >= MAX_ITEMS) break;
        if (n > 1) b.append(',');
        namedValue(b, field.name(), o.getValue(field));
      }
      b.append(']');
    } catch (IncompatibleThreadStateException e) {
      throw new IllegalStateException("thread is not suspended");
    }
  }

  static StackFrame frame(ThreadReference t, int index) throws IncompatibleThreadStateException {
    if (index < 0 || index >= t.frameCount()) throw new IllegalArgumentException("invalid frame");
    return t.frame(index);
  }

  static ObjectReference object(long id) {
    // JDI has no global object lookup; retain only IDs that this process exposed.
    return objects.get(id);
  }

  static final LinkedHashMap<Long, ObjectReference> objects = new LinkedHashMap<>(256, .75f, true);

  static void remember(ObjectReference o) {
    objects.put(o.uniqueID(), o);
    if (objects.size() > 1000) objects.remove(objects.keySet().iterator().next());
  }

  static void namedValue(StringBuilder b, String name, Value v) {
    b.append("{\"name\":")
      .append(q(trim(name)))
      .append(",\"value\":")
      .append(q(value(v)));
    if (v instanceof ObjectReference o) {
      remember(o);
      b.append(",\"object\":").append(q(Long.toString(o.uniqueID())));
    }
    b.append('}');
  }

  static String value(Value v) {
    if (v == null) return "null";
    if (v instanceof StringReference s) return "\"" + trim(s.value()) + "\"";
    if (v instanceof ObjectReference o) return trim(
      o.referenceType().name() + "@" + Long.toHexString(o.uniqueID())
    );
    return trim(v.toString());
  }

  static void appendClock(StringBuilder b) {
    for (ReferenceType type : vm.classesByName("dev.mchd.bridge.VirtualClock")) {
      Field singleton = type.fieldByName("INSTANCE");
      if (singleton == null || !(type.getValue(singleton) instanceof ObjectReference clock)) continue;
      if (clock.getValue(type.fieldByName("observed")) instanceof BooleanValue flag && flag.value()) {
        long rendered = ((LongValue) clock.getValue(type.fieldByName("rendered"))).value();
        long origin = ((LongValue) clock.getValue(type.fieldByName("origin"))).value();
        b.append(",\"renderedMs\":").append((rendered - origin) / 1_000_000.0);
      }
    }
    for (ReferenceType bridge : vm.classesByName("dev.mchd.bridge.MchdBridge")) {
      Field field = bridge.fieldByName("RUNTIME");
      if (field == null || !(bridge.getValue(field) instanceof ObjectReference runtime)) continue;
      Field execution = runtime.referenceType().fieldByName("execution");
      if (execution == null || !(runtime.getValue(execution) instanceof ObjectReference clock)) continue;
      for (String name : List.of("tick", "frame")) {
        Field counter = clock.referenceType().fieldByName(name);
        if (counter != null) b.append(',').append(q(name)).append(':').append(clock.getValue(counter));
      }
      return;
    }
  }

  static ThreadReference thread(String id) {
    if (id == null || id.isEmpty()) {
      if (stoppedThread != null) return stoppedThread;
      throw new IllegalStateException("no stopped thread");
    }
    long wanted;
    try {
      wanted = Long.parseLong(id);
    } catch (NumberFormatException e) {
      throw new IllegalArgumentException("invalid thread");
    }
    for (ThreadReference t : vm.allThreads()) if (t.uniqueID() == wanted) return t;
    throw new IllegalArgumentException("thread not found");
  }

  static void requirePaused() {
    if (stoppedSet == null) throw new IllegalStateException("VM is not paused");
  }

  static String stopEvent(Hit h) {
    String s = status(false, false, false, false);
    return "{\"event\":\"stop\"," + s.substring(1);
  }

  static String hitJson(Hit h) {
    return (
      "{\"thread\":" +
      q(trim(h.thread)) +
      ",\"className\":" +
      q(trim(h.className)) +
      ",\"method\":" +
      q(trim(h.method)) +
      ",\"line\":" +
      h.line +
      (h.source == null ? "" : ",\"source\":" + q(trim(h.source))) +
      ",\"reason\":" +
      q(h.reason) +
      "}"
    );
  }

  static String writeJson(Write write) {
    return (
      "{\"className\":" +
      q(trim(write.className)) +
      ",\"field\":" +
      q(trim(write.field)) +
      ",\"before\":" +
      q(trim(write.before)) +
      ",\"after\":" +
      q(trim(write.after)) +
      (write.object == null ? "" : ",\"object\":" + q(write.object)) +
      "}"
    );
  }

  static String specJson(Spec s) {
    return (
      "{\"id\":" +
      q(s.id) +
      ",\"action\":" +
      q(s.kind) +
      ",\"bound\":" +
      !s.requests.isEmpty() +
      (s.failure == null ? "" : ",\"error\":" + q(s.failure)) +
      (s.className == null ? "" : ",\"className\":" + q(s.className)) +
      (s.method == null ? "" : ",\"method\":" + q(s.method)) +
      (s.field == null ? "" : ",\"field\":" + q(s.field)) +
      (s.line == null ? "" : ",\"line\":" + s.line) +
      (s.trace ? ",\"trace\":true" : "") +
      "}"
    );
  }

  static int integer(Map<String, String> p, String key, int fallback) {
    if (!p.containsKey(key)) return fallback;
    try {
      return Integer.parseInt(p.get(key));
    } catch (NumberFormatException e) {
      throw new IllegalArgumentException("invalid " + key);
    }
  }

  static String required(Map<String, String> p, String k) {
    String v = p.get(k);
    if (v == null) throw new IllegalArgumentException("missing " + k);
    return v;
  }

  static String trim(String s) {
    if (s == null) return "";
    return s.length() > MAX_STRING ? s.substring(0, MAX_STRING) + "…" : s;
  }

  static String q(String s) {
    StringBuilder b = new StringBuilder("\"");
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> b.append("\\\"");
        case '\\' -> b.append("\\\\");
        case '\b' -> b.append("\\b");
        case '\f' -> b.append("\\f");
        case '\n' -> b.append("\\n");
        case '\r' -> b.append("\\r");
        case '\t' -> b.append("\\t");
        default -> {
          if (c < 32) b.append(String.format("\\u%04x", (int) c));
          else b.append(c);
        }
      }
    }
    return b.append('"').toString();
  }

  static String message(Throwable t) {
    String m = t.getMessage();
    return trim(m == null ? t.getClass().getSimpleName() : m);
  }

  static String error(Throwable t) {
    return "{\"error\":" + q(message(t)) + "}";
  }

  static void out(String s) {
    synchronized (System.out) {
      System.out.println(s);
      System.out.flush();
    }
  }

  static void close() {
    closed = true;
    try {
      EventSet s = stoppedSet;
      if (s != null) s.resume();
    } catch (RuntimeException ignored) {}
    try {
      if (vm != null) vm.dispose();
    } catch (RuntimeException ignored) {}
  }
}
