// Run once on each machine. Defer RPT output until sampling has stopped.
params ["_duration", "_warmup", "_expected", ["_kind","idle"], ["_pfh",false]];
private _role = if (isDedicated) then {"server"} else {"client"};
private _ready = diag_tickTime + _warmup;
waitUntil {diag_tickTime >= _ready};
private _snapshot = {
    [count allUnits, count vehicles, count allPlayers, diag_activeScripts, count (allMissionObjects "All"),
        count (missionNamespace getVariable ["CBA_common_perFrameHandlerArray", []]),
        count (missionNamespace getVariable ["CBA_common_eachFrameHandlerArray", []]),
        missionNamespace getVariable ["AMP_shots",0]]
};
private _startState = call _snapshot;
private _valid = {
    (_expected < 0 || {({alive _x && {_x getVariable ["AMP_fixture", false]}} count allUnits) == _expected})
        && {!hasInterface || {_kind != "map"} || {visibleMap}}
};
if !(call _valid) exitWith {["fixture start", false, _startState] call AMT_check; false};
AMP_frames = [];
AMP_gaps = 0;
AMP_paused = false;
AMP_ticks = [];
AMP_calls = createHashMap;
if (_pfh) then {call AMP_attach};
AMP_last = -1;
AMP_start = diag_tickTime;
AMP_end = AMP_start + _duration;
AMP_next = AMP_start;
AMP_done = false;
private _utc = systemTimeUTC;
AMP_cycles = 0;
private _cycles = scriptNull;
if (hasInterface && {_kind == "cycle"}) then {
    _cycles = [] spawn {
        for "_i" from 1 to 50 do {
            openMap true;
            uiSleep 0.35;
            if (!visibleMap) exitWith {};
            openMap false;
            uiSleep 0.35;
            if (visibleMap) exitWith {};
            AMP_cycles = _i;
        };
    };
};
private _view = if (hasInterface) then {
    [getPosWorld player, getDir player, cameraView, getResolution select [0,2], viewDistance, getObjectViewDistance, isGameFocused]
} else {[]};
private _handler = addMissionEventHandler ["EachFrame", {
    if (AMP_last >= 0) then {
        AMP_gaps = AMP_gaps + (diag_frameNo - AMP_last - 1);
        AMP_frames pushBack (round (diag_deltaTime * 1000000));
    } else {
        AMP_start = diag_tickTime;
    };
    AMP_last = diag_frameNo;
    if (hasInterface && {isGamePaused}) then {AMP_paused = true};
    if (diag_tickTime >= AMP_next) then {
        private _net = if (isDedicated) then {allUsers apply { (getUserInfo _x) param [9, []] }} else {[]};
        AMP_ticks pushBack [round ((diag_tickTime - AMP_start) * 1000), count AMP_frames, diag_fps, diag_fpsMin, diag_activeScripts, _net];
        AMP_next = diag_tickTime + 5;
    };
    if (diag_tickTime >= AMP_end) then {
        removeMissionEventHandler ["EachFrame", _thisEventHandler];
        AMP_elapsed = diag_tickTime - AMP_start;
        AMP_done = true;
    };
}];
waitUntil {AMP_done || {diag_tickTime > AMP_end + 5}};
if (!AMP_done) exitWith {
    removeMissionEventHandler ["EachFrame", _handler];
    "EachFrame timeout" call AMT_abort; false
};
private _finish = systemTimeUTC;
if (_pfh) then {call AMP_detach};
if (hasInterface && {_kind == "cycle"}) then {
    if (!scriptDone _cycles) then {terminate _cycles};
    openMap false;
    ["map cycles", AMP_cycles == 50, AMP_cycles] call AMT_check;
};
private _endState = call _snapshot;
["continuous frames", !AMP_paused && {AMP_gaps == 0} && {count AMP_frames > 1}, [_role, AMP_gaps, AMP_paused]] call AMT_check;
["fixture end", call _valid, _endState] call AMT_check;
if (isDedicated && {_kind == "combat"}) then {
    ["shots fired", (_endState select 7) > (_startState select 7)] call AMT_check;
};
if (hasInterface && {_kind == "map"}) then {openMap false};
private _calls = [];
{_calls pushBack [_x, _y]} forEach AMP_calls;
["sample", [_role, worldName, _utc, _finish, AMP_elapsed, _startState, _endState, _view, AMP_ticks, _calls, count AMP_frames, productVersion]] call AMT_log;
for "_i" from 0 to (count AMP_frames - 1) step 2000 do {
    ["frames", [_role, _i, AMP_frames select [_i, 2000]]] call AMT_log;
};
AMP_frames = [];
true
