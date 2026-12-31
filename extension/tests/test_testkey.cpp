// The key input DLL for test games: it must refuse every other game, and the key data must match a real keyboard.
#include "../testkey/arma_mcp_key.cpp"

#include <iostream>

static int g_fail = 0;
#define CHECK(x) \
    do { \
        if (!(x)) { \
            std::cerr << "FAIL line " << __LINE__ << ": " #x "\n"; \
            ++g_fail; \
        } \
    } while (0)

static std::string Call(const char* in) {
    char out[256] = {};
    RVExtension(out, sizeof out, in);
    return out;
}

int main() {
    SetEnvironmentVariableW(L"ARMA_MCP_KEYS", nullptr);
    CHECK(Call("play 0:35:1,100:35:0") == "not a test game");
    CHECK(Call("status") == "[0,0,0,0,\"\"]");
    CHECK(Call("nonsense") == "unknown command");

    SetEnvironmentVariableW(L"ARMA_MCP_KEYS", L"1");
    CHECK(Call("play 0:35:1,100:35:0") == "no game window");
    for (const char* bad : {"play ", "play 0:0:1", "play 0:256:1", "play 5:35:1,4:35:0", "play 0:35:2", "play 0:35:1;", "play 999999:35:1"}) {
        CHECK(Call(bad) == "bad steps");
    }
    CHECK(!g_on.load());

    RAWINPUT raw{};
    UINT size = 0;
    CHECK(OwnKey(35, nullptr, &size) == 0 && size == kKeySize);
    size = 4;
    CHECK(OwnKey(35, &raw, &size) == static_cast<UINT>(-1));
    size = sizeof raw;
    CHECK(OwnKey(35, &raw, &size) == kKeySize);
    CHECK(raw.header.dwType == RIM_TYPEKEYBOARD && raw.data.keyboard.MakeCode == 35 && raw.data.keyboard.Flags == RI_KEY_MAKE);
    CHECK(raw.data.keyboard.VKey == 'H' && raw.data.keyboard.Message == WM_KEYDOWN);
    // Up arrow: DIK 200 is scan code 72 with the extended flag.
    size = sizeof raw;
    CHECK(OwnKey(200 + kKeyUp, &raw, &size) == kKeySize);
    CHECK(raw.data.keyboard.MakeCode == 72 && raw.data.keyboard.Flags == (RI_KEY_BREAK | RI_KEY_E0) && raw.data.keyboard.VKey == VK_UP);

    if (g_fail == 0) std::cout << "test_testkey: all passed\n";
    return g_fail == 0 ? 0 : 1;
}
