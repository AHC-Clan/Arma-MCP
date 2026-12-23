#pragma once
// InputGuard.hpp — keeps a test game from using keys typed into another window.
//
// Arma 3 registers the keyboard for raw input with RIDEV_INPUTSINK, so Windows
// hands it every key even while its window is in the background. In window mode the
// engine drops those keys only while its own active flag (isGameFocused) is off,
// and a window that lost the foreground while the game was starting can keep that
// flag on. The game then runs shortcuts from whatever the person types elsewhere.
//
// The guard removes RIDEV_INPUTSINK from that registration. Windows then delivers
// keys only while the game is in the foreground, whatever the flag says. It sends
// the game no message: WM_ACTIVATE makes the engine call SendInput, which has hung.
//
// The engine registers the keyboard again on activation changes, so a thread checks
// ten times a second. It runs only in test games (IsTestGame), never in a game a
// person started to play.

#include <string>
#include <vector>

namespace ahc::inputguard {

// True for a game the daemon launched (gamePipeSet: ARMA_MCP_GAME_PIPE is present)
// and for one started by a script with -window and a -profiles folder under one of
// tempDirs. The second rule matches isExternalTestGame in the daemon's window tiler.
bool IsTestGame(bool gamePipeSet, const std::vector<std::wstring>& args,
                const std::vector<std::wstring>& tempDirs);

// Removes RIDEV_INPUTSINK from this process's keyboard registration. Other flags,
// the target window and other devices stay as they are. True when it changed one.
bool StripKeyboardSink();

// Starts the guard thread once. Does nothing outside a test game.
void Start();

// {"on":"1","stripped":"2"}. stripped counts how often the flag was removed.
std::string StatusJson();

} // namespace ahc::inputguard
