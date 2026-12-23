#include "..\script_component.hpp"
/*
 * fn_guardInput - preStart. Loads the extension while the game is still starting, so
 * its keyboard guard is on before a test game can use keys typed into another window.
 * A multiplayer client has no server bridge and would load the DLL late or never.
 * Outside a test game the guard stays off (extension/src/InputGuard.hpp).
 */
if (!hasInterface) exitWith {};
EXTENSION callExtension "inputGuard";
