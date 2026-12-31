// arma_mcp_key: presses keys inside one test game, without the real keyboard and without focus.
//
// This DLL is NOT part of the mod. The daemon copies it into the stack folder of a test
// game it launched and calls it there. It refuses to work in any other game: the daemon
// sets ARMA_MCP_KEYS only for clients that run on a daemon-made profile.
//
// Arma reads the keyboard through raw input. The DLL replaces GetRawInputData in the game's
// import table and posts WM_INPUT with handles that point into its own table. For those
// handles it fills in the key itself, for every other handle it calls the original.
//
// While keys are being pressed (g_on) the game believes its window is active. The engine then
// calls SendInput, SetCursorPos, ClipCursor, ShowCursor and SetFocus. Those imports are
// replaced too, so they never touch the person's mouse or another window. Keys and mouse
// moves of the person are dropped for that time. With g_on off every detour passes through.
//
// Commands (callExtension):
//   play <ms>:<code>:<0|1>,...   press (1) or release (0) a DIK code at that time
//   stop                         release everything now
//   status                       [on, posted, read, dropped, "error"]

#ifndef WIN32_LEAN_AND_MEAN
#  define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#  define NOMINMAX
#endif
#include <windows.h>

#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <string>
#include <system_error>
#include <thread>
#include <vector>

namespace {

constexpr UINT kKeySize = static_cast<UINT>(sizeof(RAWINPUTHEADER) + sizeof(RAWKEYBOARD));
constexpr int kKeyUp = 256;
constexpr size_t kMaxEvents = 4096;
constexpr DWORD kMaxMs = 120000;
constexpr DWORD kSettleMs = 150;
constexpr DWORD kDrainMs = 3000;

struct Event {
    DWORD at;
    int code; // DIK code. Codes above 127 are extended keys.
    bool down;
};

std::atomic<bool> g_on{false};
std::atomic<bool> g_running{false};
std::atomic<bool> g_stop{false};
std::atomic<long> g_posted{0}, g_read{0}, g_dropped{0};
std::atomic<const char*> g_error{""};
char g_marks[512];
HANDLE g_keyboard = nullptr;

using GetRawInputDataFn = UINT(WINAPI*)(HRAWINPUT, UINT, LPVOID, PUINT, UINT);
using SendInputFn = UINT(WINAPI*)(UINT, LPINPUT, int);
using SetCursorPosFn = BOOL(WINAPI*)(int, int);
using ClipCursorFn = BOOL(WINAPI*)(const RECT*);
using ShowCursorFn = int(WINAPI*)(BOOL);
using SetFocusFn = HWND(WINAPI*)(HWND);
GetRawInputDataFn g_getRawInputData = nullptr;
SendInputFn g_sendInput = nullptr;
SetCursorPosFn g_setCursorPos = nullptr;
ClipCursorFn g_clipCursor = nullptr;
ShowCursorFn g_showCursor = nullptr;
SetFocusFn g_setFocus = nullptr;

UINT OwnKey(int mark, LPVOID data, PUINT size) {
    if (size == nullptr) return static_cast<UINT>(-1);
    if (data == nullptr) {
        *size = kKeySize;
        return 0;
    }
    if (*size < kKeySize) {
        *size = kKeySize;
        SetLastError(ERROR_INSUFFICIENT_BUFFER);
        return static_cast<UINT>(-1);
    }
    const int code = mark & 0xFF;
    const bool up = mark >= kKeyUp;
    const bool extended = (code & 0x80) != 0;
    const UINT scan = static_cast<UINT>(code & 0x7F);
    RAWINPUT raw{};
    raw.header.dwType = RIM_TYPEKEYBOARD;
    raw.header.dwSize = kKeySize;
    raw.header.hDevice = g_keyboard;
    raw.header.wParam = RIM_INPUT;
    raw.data.keyboard.MakeCode = static_cast<USHORT>(scan);
    raw.data.keyboard.Flags = static_cast<USHORT>((up ? RI_KEY_BREAK : RI_KEY_MAKE) | (extended ? RI_KEY_E0 : 0));
    raw.data.keyboard.VKey = static_cast<USHORT>(MapVirtualKeyW(extended ? (0xE000u | scan) : scan, MAPVK_VSC_TO_VK_EX));
    raw.data.keyboard.Message = up ? WM_KEYUP : WM_KEYDOWN;
    std::memcpy(data, &raw, kKeySize);
    *size = kKeySize;
    g_read.fetch_add(1);
    return kKeySize;
}

UINT WINAPI OnGetRawInputData(HRAWINPUT handle, UINT command, LPVOID data, PUINT size, UINT header) {
    const ULONG_PTR at = reinterpret_cast<ULONG_PTR>(handle) - reinterpret_cast<ULONG_PTR>(g_marks);
    if (at < sizeof g_marks && command == RID_INPUT) return OwnKey(static_cast<int>(at), data, size);
    const UINT got = g_getRawInputData(handle, command, data, size, header);
    if (!g_on.load() || command != RID_INPUT || data == nullptr || got == static_cast<UINT>(-1)) return got;
    // The person is typing or moving the mouse somewhere else. The game must not see it.
    RAWINPUT* raw = static_cast<RAWINPUT*>(data);
    if (raw->header.dwType == RIM_TYPEMOUSE) {
        raw->data.mouse.usButtonFlags = 0;
        raw->data.mouse.usButtonData = 0;
        raw->data.mouse.lLastX = 0;
        raw->data.mouse.lLastY = 0;
        g_dropped.fetch_add(1);
    } else if (raw->header.dwType == RIM_TYPEKEYBOARD) {
        raw->data.keyboard.MakeCode = 0;
        raw->data.keyboard.VKey = 0xFF;
        raw->data.keyboard.Message = 0;
        g_dropped.fetch_add(1);
    }
    return got;
}

UINT WINAPI OnSendInput(UINT n, LPINPUT in, int size) { return g_on.load() ? n : g_sendInput(n, in, size); }
BOOL WINAPI OnSetCursorPos(int x, int y) { return g_on.load() ? TRUE : g_setCursorPos(x, y); }
BOOL WINAPI OnClipCursor(const RECT* r) { return g_on.load() ? TRUE : g_clipCursor(r); }
// Callers loop until the counter goes below 0 or reaches 0, so answer with the value that ends the loop.
int WINAPI OnShowCursor(BOOL show) { return g_on.load() ? (show ? 0 : -1) : g_showCursor(show); }
HWND WINAPI OnSetFocus(HWND w) { return g_on.load() ? w : g_setFocus(w); }

// Points one user32 import of the game exe at detour. False when the exe does not import it.
template <typename Fn>
bool Replace(const char* name, Fn detour, Fn& original) {
    if (original != nullptr) return true;
    BYTE* base = reinterpret_cast<BYTE*>(GetModuleHandleW(nullptr));
    const auto* nt = reinterpret_cast<IMAGE_NT_HEADERS*>(base + reinterpret_cast<IMAGE_DOS_HEADER*>(base)->e_lfanew);
    const IMAGE_DATA_DIRECTORY dir = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
    if (dir.VirtualAddress == 0) return false;
    for (auto* lib = reinterpret_cast<IMAGE_IMPORT_DESCRIPTOR*>(base + dir.VirtualAddress); lib->Name != 0; ++lib) {
        if (lib->OriginalFirstThunk == 0 || _stricmp(reinterpret_cast<char*>(base + lib->Name), "user32.dll") != 0) continue;
        auto* entry = reinterpret_cast<IMAGE_THUNK_DATA*>(base + lib->OriginalFirstThunk);
        auto* slot = reinterpret_cast<IMAGE_THUNK_DATA*>(base + lib->FirstThunk);
        for (; entry->u1.AddressOfData != 0; ++entry, ++slot) {
            if (IMAGE_SNAP_BY_ORDINAL(entry->u1.Ordinal)) continue;
            if (std::strcmp(reinterpret_cast<IMAGE_IMPORT_BY_NAME*>(base + entry->u1.AddressOfData)->Name, name) != 0) continue;
            DWORD old = 0;
            if (!VirtualProtect(&slot->u1.Function, sizeof(void*), PAGE_READWRITE, &old)) return false;
            original = reinterpret_cast<Fn>(slot->u1.Function);
            InterlockedExchangePointer(reinterpret_cast<void**>(&slot->u1.Function), reinterpret_cast<void*>(detour));
            VirtualProtect(&slot->u1.Function, sizeof(void*), old, &old);
            return true;
        }
    }
    return false;
}

bool Install() {
    // All of them must be in place before the game is told that it is active.
    return Replace("SendInput", &OnSendInput, g_sendInput) && Replace("SetCursorPos", &OnSetCursorPos, g_setCursorPos) &&
           Replace("ClipCursor", &OnClipCursor, g_clipCursor) && Replace("ShowCursor", &OnShowCursor, g_showCursor) &&
           Replace("SetFocus", &OnSetFocus, g_setFocus) &&
           Replace("GetRawInputData", &OnGetRawInputData, g_getRawInputData);
}

BOOL CALLBACK FindGame(HWND window, LPARAM to) {
    DWORD process = 0;
    char name[16] = {};
    GetWindowThreadProcessId(window, &process);
    if (process != GetCurrentProcessId() || GetClassNameA(window, name, 16) == 0 || std::strcmp(name, "Arma 3") != 0) return TRUE;
    *reinterpret_cast<HWND*>(to) = window;
    return FALSE;
}

HWND GameWindow() {
    HWND w = nullptr;
    EnumWindows(FindGame, reinterpret_cast<LPARAM>(&w));
    return w;
}

void FindKeyboard() {
    if (g_keyboard != nullptr) return;
    UINT n = 0;
    if (GetRawInputDeviceList(nullptr, &n, sizeof(RAWINPUTDEVICELIST)) != 0 || n == 0) return;
    std::vector<RAWINPUTDEVICELIST> list(n);
    const UINT got = GetRawInputDeviceList(list.data(), &n, sizeof(RAWINPUTDEVICELIST));
    if (got == static_cast<UINT>(-1)) return;
    for (UINT i = 0; i < got; ++i) {
        if (list[i].dwType != RIM_TYPEKEYBOARD) continue;
        g_keyboard = list[i].hDevice;
        return;
    }
}

void Post(HWND w, int code, bool down) {
    if (PostMessageW(w, WM_INPUT, RIM_INPUT, reinterpret_cast<LPARAM>(&g_marks[(down ? 0 : kKeyUp) + code]))) g_posted.fetch_add(1);
}

void Run(HWND w, std::vector<Event> events) {
    DWORD_PTR ignored = 0;
    bool held[256] = {};
    const bool wake = GetForegroundWindow() != w;
    // Wait for the game to handle the message, so the calls it makes meet the detours.
    if (wake && !SendMessageTimeoutW(w, WM_ACTIVATE, WA_ACTIVE, 0, SMTO_ABORTIFHUNG, kDrainMs, &ignored)) g_error = "the game window did not answer";
    if (g_error.load()[0] == '\0') {
        Sleep(kSettleMs);
        const ULONGLONG start = GetTickCount64();
        for (const Event& e : events) {
            while (!g_stop.load() && GetTickCount64() - start < e.at) Sleep(1);
            if (g_stop.load()) break;
            Post(w, e.code, e.down);
            held[e.code] = e.down;
        }
    }
    for (int i = 0; i < 256; ++i) {
        if (held[i]) Post(w, i, false);
    }
    const ULONGLONG until = GetTickCount64() + kDrainMs;
    while (g_read.load() < g_posted.load() && GetTickCount64() < until) Sleep(5);
    // The engine handles a key on its next frame.
    Sleep(kSettleMs);
    if (wake) SendMessageTimeoutW(w, WM_ACTIVATE, WA_INACTIVE, 0, SMTO_ABORTIFHUNG, kDrainMs, &ignored);
    g_on = false;
    g_running = false;
}

bool Parse(const char* text, std::vector<Event>& out) {
    DWORD last = 0;
    while (*text != '\0') {
        char* end = nullptr;
        const unsigned long at = std::strtoul(text, &end, 10);
        if (end == text || *end != ':') return false;
        text = end + 1;
        const unsigned long code = std::strtoul(text, &end, 10);
        if (end == text || *end != ':' || code == 0 || code > 255) return false;
        text = end + 1;
        if (*text != '0' && *text != '1') return false;
        if (at < last || at > kMaxMs || out.size() >= kMaxEvents) return false;
        last = at;
        out.push_back({at, static_cast<int>(code), *text == '1'});
        ++text;
        if (*text == ',') ++text;
        else if (*text != '\0') return false;
    }
    return !out.empty();
}

const char* Play(const char* text) {
    if (GetEnvironmentVariableW(L"ARMA_MCP_KEYS", nullptr, 0) == 0) return "not a test game";
    std::vector<Event> events;
    if (!Parse(text, events)) return "bad steps";
    const HWND w = GameWindow();
    if (w == nullptr) return "no game window";
    if (g_running.exchange(true)) return "busy";
    // The detours stay in the import table, so the DLL must stay loaded.
    HMODULE self = nullptr;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
                            reinterpret_cast<LPCWSTR>(&OnGetRawInputData), &self) ||
        !Install()) {
        g_running = false;
        return "could not hook the game";
    }
    FindKeyboard();
    g_stop = false;
    g_error = "";
    g_posted = 0;
    g_read = 0;
    g_dropped = 0;
    g_on = true;
    try {
        std::thread(Run, w, std::move(events)).detach();
    } catch (const std::system_error&) {
        g_on = false;
        g_running = false;
        return "no thread";
    }
    return "ok";
}

void Answer(char* out, unsigned int size, const char* text) {
    if (out != nullptr && size > 0) strncpy_s(out, size, text, _TRUNCATE);
}

} // namespace

extern "C" {

__declspec(dllexport) void __stdcall RVExtensionVersion(char* out, unsigned int size) { Answer(out, size, "arma_mcp_key 1"); }

__declspec(dllexport) void __stdcall RVExtension(char* out, unsigned int size, const char* in) {
    try {
        if (std::strncmp(in, "play ", 5) == 0) return Answer(out, size, Play(in + 5));
        if (std::strcmp(in, "stop") == 0) {
            g_stop = true;
            return Answer(out, size, "ok");
        }
        if (std::strcmp(in, "status") == 0) {
            char text[160];
            std::snprintf(text, sizeof text, "[%d,%ld,%ld,%ld,\"%s\"]", g_running.load() ? 1 : 0, g_posted.load(), g_read.load(),
                          g_dropped.load(), g_error.load());
            return Answer(out, size, text);
        }
        Answer(out, size, "unknown command");
    } catch (const std::bad_alloc&) {
        Answer(out, size, "no memory");
    }
}

}
