// test_inputguard.cpp — which games the input guard runs in, and what it changes in
// this process's raw input registration. Sends no input and shows no window.
#include "../src/InputGuard.hpp"

#include <cstdio>
#include <string>
#include <vector>

#if defined(_WIN32)
#  ifndef WIN32_LEAN_AND_MEAN
#    define WIN32_LEAN_AND_MEAN
#  endif
#  include <windows.h>
#endif

using namespace ahc::inputguard;

static int g_failures = 0;
#define CHECK(cond) do { if (!(cond)) { std::printf("FAIL: %s (line %d)\n", #cond, __LINE__); ++g_failures; } } while (0)

#if defined(_WIN32)

static RAWINPUTDEVICE Registered(USHORT usage) {
    UINT count = 0;
    GetRegisteredRawInputDevices(nullptr, &count, sizeof(RAWINPUTDEVICE));
    std::vector<RAWINPUTDEVICE> all(count ? count : 1);
    const UINT got = GetRegisteredRawInputDevices(all.data(), &count, sizeof(RAWINPUTDEVICE));
    for (UINT i = 0; got != static_cast<UINT>(-1) && i < got; ++i) {
        if (all[i].usUsagePage == 1 && all[i].usUsage == usage) return all[i];
    }
    return RAWINPUTDEVICE{};
}

static void TestWhichGames() {
    using Args = std::vector<std::wstring>;
    const std::vector<std::wstring> temp{LR"(C:\Users\me\AppData\Local\Temp\)"};

    // A game the daemon launched, whatever its arguments.
    CHECK(IsTestGame(true, Args{}, temp));

    // Started by a script: -window and a profile under the temp folder.
    CHECK(IsTestGame(false, Args{L"-window", LR"(-profiles=C:\Users\me\AppData\Local\Temp\t1\prof)"}, temp));
    CHECK(IsTestGame(false, Args{LR"(-PROFILES=c:/users/ME/appdata/local/temp/t1)", L"-Window"}, temp));

    // A game someone plays.
    CHECK(!IsTestGame(false, Args{}, temp));
    CHECK(!IsTestGame(false, Args{L"-window"}, temp));
    CHECK(!IsTestGame(false, Args{L"-window", LR"(-profiles=D:\ArmaProfiles)"}, temp));
    CHECK(!IsTestGame(false, Args{LR"(-profiles=C:\Users\me\AppData\Local\Temp\t1)"}, temp));

    // Not under the temp folder: the folder itself, a sibling, a relative path, a way out.
    CHECK(!IsTestGame(false, Args{L"-window", LR"(-profiles=C:\Users\me\AppData\Local\Temp)"}, temp));
    CHECK(!IsTestGame(false, Args{L"-window", LR"(-profiles=C:\Users\me\AppData\Local\Temp2\t1)"}, temp));
    CHECK(!IsTestGame(false, Args{L"-window", L"-profiles=t1"}, temp));
    CHECK(!IsTestGame(false, Args{L"-window", LR"(-profiles=C:\Users\me\AppData\Local\Temp\..\t1)"}, temp));
    CHECK(!IsTestGame(false, Args{L"-window", LR"(-profiles=C:\Users\me\AppData\Local\Temp\t1)"}, {}));
}

static void TestStrip() {
    // Nothing registered.
    CHECK(!StripKeyboardSink());

    const HWND wnd = CreateWindowExW(0, L"STATIC", L"", WS_OVERLAPPED, 0, 0, 10, 10, nullptr, nullptr,
                                     GetModuleHandleW(nullptr), nullptr);
    CHECK(wnd != nullptr);

    // The flags Arma 3 2.22 uses for the keyboard, and a mouse next to it.
    const DWORD engineFlags = RIDEV_INPUTSINK | RIDEV_NOHOTKEYS;
    RAWINPUTDEVICE devices[2] = {{1, 6, engineFlags, wnd}, {1, 2, 0, wnd}};
    CHECK(RegisterRawInputDevices(devices, 2, sizeof(devices[0])));
    CHECK(Registered(6).dwFlags == engineFlags);

    CHECK(StripKeyboardSink());
    CHECK(Registered(6).dwFlags == RIDEV_NOHOTKEYS);
    CHECK(Registered(6).hwndTarget == wnd);
    CHECK(Registered(2).usUsage == 2);
    CHECK(Registered(2).dwFlags == 0);
    CHECK(Registered(2).hwndTarget == wnd);

    // Already removed: nothing to do.
    CHECK(!StripKeyboardSink());

    // The engine registers again on an activation change.
    CHECK(RegisterRawInputDevices(devices, 1, sizeof(devices[0])));
    CHECK(StripKeyboardSink());
    CHECK(Registered(6).dwFlags == RIDEV_NOHOTKEYS);

    // A mouse that keeps its own sink flag is not ours to change.
    RAWINPUTDEVICE mouse{1, 2, RIDEV_INPUTSINK, wnd};
    CHECK(RegisterRawInputDevices(&mouse, 1, sizeof(mouse)));
    CHECK(!StripKeyboardSink());
    CHECK(Registered(2).dwFlags == RIDEV_INPUTSINK);

    DestroyWindow(wnd);
}

static void TestThread() {
    // Not a test game: stays off.
    CHECK(StatusJson().find("\"on\":\"0\"") != std::string::npos);

    SetEnvironmentVariableW(L"ARMA_MCP_GAME_PIPE", LR"(\\.\pipe\arma_mcp_s_test)");
    Start();
    Start(); // a second call starts no second thread
    CHECK(StatusJson().find("\"on\":\"1\"") != std::string::npos);

    const HWND wnd = CreateWindowExW(0, L"STATIC", L"", WS_OVERLAPPED, 0, 0, 10, 10, nullptr, nullptr,
                                     GetModuleHandleW(nullptr), nullptr);
    RAWINPUTDEVICE keyboard{1, 6, RIDEV_INPUTSINK | RIDEV_NOHOTKEYS, wnd};
    CHECK(RegisterRawInputDevices(&keyboard, 1, sizeof(keyboard)));
    for (int i = 0; i < 40 && (Registered(6).dwFlags & RIDEV_INPUTSINK) != 0; ++i) Sleep(50);
    CHECK(Registered(6).dwFlags == RIDEV_NOHOTKEYS);
    Sleep(50); // the counter moves right after the registration
    CHECK(StatusJson().find("\"stripped\":\"1\"") != std::string::npos);
    DestroyWindow(wnd);
}

#endif

int main() {
#if defined(_WIN32)
    TestWhichGames();
    TestStrip();
    TestThread();
#endif
    if (g_failures == 0) std::printf("test_inputguard: ALL PASS\n");
    else std::printf("test_inputguard: %d FAILURE(S)\n", g_failures);
    return g_failures == 0 ? 0 : 1;
}
