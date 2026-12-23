#include "InputGuard.hpp"

#include <atomic>
#include <chrono>
#include <system_error>
#include <thread>

#if defined(_WIN32)
#  ifndef WIN32_LEAN_AND_MEAN
#    define WIN32_LEAN_AND_MEAN
#  endif
#  ifndef NOMINMAX
#    define NOMINMAX
#  endif
#  include <windows.h>
#  include <shellapi.h>
#endif

#include "Json.hpp"

namespace ahc::inputguard {

namespace {

std::atomic<bool> g_started{false};
std::atomic<bool> g_on{false};
std::atomic<unsigned> g_stripped{0};

#if defined(_WIN32)

constexpr auto kCheckInterval = std::chrono::milliseconds(100);
constexpr USHORT kGenericDesktopPage = 1;
constexpr USHORT kKeyboardUsage = 6;

// Absolute long path without a trailing separator. Empty when it cannot be resolved.
std::wstring FullPath(const std::wstring& path) {
    wchar_t full[MAX_PATH * 2] = {};
    constexpr DWORD cap = MAX_PATH * 2;
    const DWORD n = GetFullPathNameW(path.c_str(), cap, full, nullptr);
    if (n == 0 || n >= cap) return {};
    wchar_t longer[MAX_PATH * 2] = {};
    const DWORD m = GetLongPathNameW(full, longer, cap); // fails when the folder does not exist yet
    std::wstring out = (m == 0 || m >= cap) ? std::wstring(full, n) : std::wstring(longer, m);
    while (!out.empty() && (out.back() == L'\\' || out.back() == L'/')) out.pop_back();
    return out;
}

bool SameText(const std::wstring& a, const std::wstring& b) {
    return CompareStringOrdinal(a.c_str(), static_cast<int>(a.size()), b.c_str(), static_cast<int>(b.size()), TRUE) ==
           CSTR_EQUAL;
}

bool IsAbsolute(const std::wstring& p) {
    const auto sep = [](wchar_t c) { return c == L'\\' || c == L'/'; };
    if (p.size() >= 3 && p[1] == L':' && sep(p[2])) return true;
    return p.size() >= 2 && sep(p[0]) && sep(p[1]);
}

bool IsUnder(const std::wstring& path, const std::wstring& root) {
    const std::wstring p = FullPath(path);
    const std::wstring r = FullPath(root);
    return !r.empty() && p.size() > r.size() && p[r.size()] == L'\\' && SameText(p.substr(0, r.size()), r);
}

std::vector<std::wstring> CommandLineArgs() {
    std::vector<std::wstring> out;
    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (argv == nullptr) return out;
    for (int i = 1; i < argc; ++i) out.emplace_back(argv[i]);
    LocalFree(argv);
    return out;
}

std::vector<std::wstring> TempDirs() {
    std::vector<std::wstring> out;
    wchar_t buf[MAX_PATH + 1] = {};
    const DWORD n = GetTempPathW(MAX_PATH + 1, buf);
    if (n > 0 && n <= MAX_PATH) out.emplace_back(buf, n);
    // A script can start the game with TEMP pointing somewhere else.
    wchar_t local[MAX_PATH + 1] = {};
    const DWORD m = GetEnvironmentVariableW(L"LOCALAPPDATA", local, MAX_PATH + 1);
    if (m > 0 && m <= MAX_PATH) out.push_back(std::wstring(local, m) + L"\\Temp");
    return out;
}

#endif

} // namespace

bool IsTestGame(bool gamePipeSet, const std::vector<std::wstring>& args,
                const std::vector<std::wstring>& tempDirs) {
#if defined(_WIN32)
    if (gamePipeSet) return true;
    static const std::wstring kProfiles = L"-profiles=";
    bool windowed = false;
    std::wstring profiles;
    for (const std::wstring& arg : args) {
        if (SameText(arg, L"-window")) windowed = true;
        if (arg.size() > kProfiles.size() && SameText(arg.substr(0, kProfiles.size()), kProfiles)) {
            profiles = arg.substr(kProfiles.size());
        }
    }
    if (!windowed || !IsAbsolute(profiles)) return false;
    for (const std::wstring& dir : tempDirs) {
        if (!dir.empty() && IsUnder(profiles, dir)) return true;
    }
    return false;
#else
    (void)gamePipeSet;
    (void)args;
    (void)tempDirs;
    return false;
#endif
}

bool StripKeyboardSink() {
#if defined(_WIN32)
    UINT count = 0;
    if (GetRegisteredRawInputDevices(nullptr, &count, sizeof(RAWINPUTDEVICE)) == static_cast<UINT>(-1) &&
        GetLastError() != ERROR_INSUFFICIENT_BUFFER) {
        return false;
    }
    if (count == 0) return false;
    std::vector<RAWINPUTDEVICE> devices(count);
    const UINT got = GetRegisteredRawInputDevices(devices.data(), &count, sizeof(RAWINPUTDEVICE));
    // The engine added a device in between. The next check reads the new list.
    if (got == static_cast<UINT>(-1)) return false;
    for (UINT i = 0; i < got; ++i) {
        RAWINPUTDEVICE d = devices[i];
        if (d.usUsagePage != kGenericDesktopPage || d.usUsage != kKeyboardUsage) continue;
        if ((d.dwFlags & RIDEV_INPUTSINK) == 0) return false;
        d.dwFlags &= ~static_cast<DWORD>(RIDEV_INPUTSINK);
        return RegisterRawInputDevices(&d, 1, sizeof(d)) != FALSE;
    }
#endif
    return false;
}

void Start() {
#if defined(_WIN32)
    if (g_started.exchange(true)) return;
    const bool gamePipeSet = GetEnvironmentVariableW(L"ARMA_MCP_GAME_PIPE", nullptr, 0) > 0;
    if (!IsTestGame(gamePipeSet, CommandLineArgs(), TempDirs())) return;

    // The thread runs until the game exits, so the DLL must stay loaded.
    HMODULE self = nullptr;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
                            reinterpret_cast<LPCWSTR>(&StripKeyboardSink), &self)) {
        return;
    }
    try {
        std::thread([] {
            for (;;) {
                if (StripKeyboardSink()) g_stripped.fetch_add(1, std::memory_order_relaxed);
                std::this_thread::sleep_for(kCheckInterval);
            }
        }).detach();
        g_on.store(true, std::memory_order_release);
    } catch (const std::system_error&) {
        // No thread: the game runs without the guard, as before.
    }
#endif
}

std::string StatusJson() {
    const json::Object o{
        {"on", g_on.load(std::memory_order_acquire) ? "1" : "0"},
        {"stripped", std::to_string(g_stripped.load(std::memory_order_relaxed))},
    };
    return json::Serialize(o);
}

} // namespace ahc::inputguard
