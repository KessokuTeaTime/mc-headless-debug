package dev.mchd.bridge;

import com.mojang.brigadier.exceptions.CommandSyntaxException;
import dev.mchd.bridge.mixin.AbstractContainerScreenAccessor;
import net.minecraft.world.inventory.Slot;
import dev.mchd.bridge.mixin.MouseHandlerInvoker;
import java.util.List;
import net.minecraft.client.MouseHandler;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.multiplayer.MultiPlayerGameMode;
import net.minecraft.client.input.KeyEvent;
import net.minecraft.commands.Commands;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.ParseContext;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Vec3i;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.ContainerInput;
import net.minecraft.world.level.levelgen.structure.templatesystem.StructureTemplate;

final class BridgeApi {
	private BridgeApi() {}

	static Slot hoveredSlot(AbstractContainerScreenAccessor screen) {
		var widget = screen.mchd$getHoveredWidget();
		return widget == null ? null : widget.slot();
	}

	static KeyEvent key(int key, int scan, int modifiers, boolean repeat) {
		return new KeyEvent(key, scan, modifiers, repeat);
	}

	static double x(MouseHandler mouse) { return ((MouseHandlerInvoker) mouse).mchd$x(); }
	static double y(MouseHandler mouse) { return ((MouseHandlerInvoker) mouse).mchd$y(); }
	static boolean visible(AbstractWidget widget) { return widget.isVisible(); }

	static void menuClick(
			MultiPlayerGameMode gameMode,
			int menuId,
			int slot,
			int button,
			ContainerInput input,
			Player player
	) {
		gameMode.handleContainerInput(menuId, slot, button, input, player);
	}
	static boolean pressed(MouseHandler mouse, int button) {
		var active = ((MouseHandlerInvoker) mouse).mchd$activeButton();
		return active != null && active.button() == NativeInput.button(button, 0).button();
	}

	static StructureTemplate captureRegion(ServerLevel level, BlockPos origin, Vec3i size) {
		return StructureTemplate.createFromWorld(level, origin, size, "mchd", true, List.of());
	}

	static int execute(Commands commands, CommandSourceStack source, String text) throws CommandSyntaxException {
		int[] result = {0};
		var caller = source.withCallback((success, value) -> { if (success) result[0] += value; });
		var parsed = commands.parseBox().parse(text, ParseContext.of(caller));
		// performCommand handles syntax failures internally; RPC callers must see them.
		parsed.unpack();
		Commands.performCommand(caller, parsed, text);
		return result[0];
	}
}
