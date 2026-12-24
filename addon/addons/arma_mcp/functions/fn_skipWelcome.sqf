#include "..\script_component.hpp"
/*
 * fn_skipWelcome - in a test game, marks first-run welcome windows as already seen.
 * RHS shows its window even in an -autotest run, and the mission does not start until
 * someone presses CONTINUE.
 *
 * Called while the main menu row loads: the engine loads controls before the display,
 * and the display's onLoad is where the windows open. preStart is too early, because
 * the engine reads the profile again after it and drops the values.
 *
 * The daemon writes the same values to the profiles it makes (profileVars.ts), so keep
 * both lists equal. This one covers games a script starts without the daemon.
 * A game a person started keeps its windows: the DLL reports "on" only in a test game.
 */
if (((EXTENSION callExtension "inputGuard") find """on"":""1""") < 0) exitWith {};
{
    profileNamespace setVariable _x;
} forEach [
    ["BIS_welcomeScreenShown", 1],
    ["RHS_welcomeShown", true]
];
