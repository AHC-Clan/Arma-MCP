// The stack owns this mission. Touch only units created for this test.
params ["_kind", "_count", "_token"];
if (isDedicated) then {
    {deleteVehicle _x} forEach (missionNamespace getVariable ["AMP_units", []]);
    {if (!isNull _x) then {deleteGroup _x}} forEach (missionNamespace getVariable ["AMP_groups", []]);
    AMP_units = [];
    AMP_groups = [];
    AMP_shots = 0;
    setDate [2035,6,21,12,0];
    0 setOvercast 0;
    0 setFog 0;
    0 setRain 0;
    private _origin = getPosATL (allPlayers select 0);
    private _group = grpNull;
    for "_i" from 0 to (_count - 1) do {
        private _enemy = _kind == "combat" && {_i >= _count / 2};
        if ((_i mod 10) == 0 || {_enemy && {side _group != east}}) then {
            _group = createGroup [if (_enemy) then {east} else {west}, true];
            AMP_groups pushBack _group;
        };
        private _space = if (_kind == "crowd") then {1.5} else {3};
        private _row = floor (_i / 10);
        private _p = [(_origin select 0) + ((_i mod 10) - 4.5) * _space,
            (_origin select 1) + 10 + _row * _space + (if (_enemy) then {35} else {0}), 0];
        private _unit = _group createUnit [if (_enemy) then {"O_Soldier_F"} else {"B_Soldier_F"}, _p, [], 0, "CAN_COLLIDE"];
        _unit setVariable ["AMP_fixture", true, true];
        _unit allowDamage false;
        _unit setDir (if (_enemy) then {180} else {0});
        _unit setUnitPos "UP";
        doStop _unit;
        if (_kind == "combat") then {
            _unit addEventHandler ["Fired", {AMP_shots = AMP_shots + 1}];
            _group setCombatMode "RED";
        };
        AMP_units pushBack _unit;
    };
    if (_kind == "combat") then {
        {private _a = _x; {if (side _a != side _x) then {_a reveal [_x,4]}} forEach AMP_units} forEach AMP_groups;
    };
    AMP_scene = _token;
    publicVariable "AMP_scene";
} else {
    player allowDamage false;
    player setDir 0;
    private _until = diag_tickTime + 30;
    waitUntil {
        sleep 0.1;
        (missionNamespace getVariable ["AMP_scene", ""]) == _token || {diag_tickTime >= _until}
    };
    ["scene ready", (missionNamespace getVariable ["AMP_scene", ""]) == _token] call AMT_check;
    if (_kind == "map") then {openMap true};
};
true
