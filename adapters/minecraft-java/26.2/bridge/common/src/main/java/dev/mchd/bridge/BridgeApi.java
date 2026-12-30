package dev.mchd.bridge;

import com.mojang.brigadier.exceptions.CommandSyntaxException;
import dev.mchd.bridge.mixin.AbstractContainerScreenAccessor;
import net.minecraft.world.inventory.Slot;
import java.util.List;
import net.minecraft.client.MouseHandler;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.multiplayer.MultiPlayerGameMode;
import net.minecraft.client.input.KeyEvent;
import net.minecraft.commands.Commands;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Vec3i;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.ContainerInput;
import net.minecraft.world.level.levelgen.structure.templatesystem.StructureTemplate;

final class BridgeApi {
	private BridgeApi() {}

	static Slot hoveredSlot(AbstractContainerScreenAccessor screen) { return screen.mchd$getHoveredSlot(); }

	static KeyEvent key(int key, int scan, int modifiers, boolean repeat) {
		return new KeyEvent(key, scan, modifiers);
	}

	static double x(MouseHandler mouse) { return mouse.xpos(); }
	static double y(MouseHandler mouse) { return mouse.ypos(); }
	static boolean visible(AbstractWidget widget) { return widget.visible; }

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
		return switch (button) {
			case 0 -> mouse.isLeftPressed();
			case 1 -> mouse.isRightPressed();
			case 2 -> mouse.isMiddlePressed();
			default -> throw new IllegalArgumentException("Unknown button " + button);
		};
	}

	static StructureTemplate captureRegion(ServerLevel level, BlockPos origin, Vec3i size) {
		var template = new StructureTemplate();
		template.fillFromWorld(level, origin, size, true, List.of());
		return template;
	}

	static int execute(Commands commands, CommandSourceStack source, String text) throws CommandSyntaxException {
		return commands.getDispatcher().execute(text, source);
	}
}
