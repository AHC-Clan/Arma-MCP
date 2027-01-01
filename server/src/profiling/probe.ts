// The batch runner supplies AMT_log. A fixed frame and a slow-frame trap
// must not be armed at the same time. Slow captures are for disposable games.
export function nativeProbe(token: string, count = 3, radius = 30, slowMs = 0) {
  if (
    !/^[a-z0-9]{6,32}$/.test(token) ||
    !Number.isInteger(count) ||
    count < 0 ||
    count > 6 ||
    !Number.isInteger(radius) ||
    radius < 1 ||
    radius > 200 ||
    !Number.isInteger(slowMs) ||
    slowMs < 0 ||
    slowMs > 2000 ||
    (slowMs > 0 && !count)
  )
    throw Error('프로파일링 인자를 확인하세요.');
  const capability = slowMs ? 'diag_captureSlowFrame' : 'diag_captureFrameToFile';
  const capture = slowMs
    ? `call compile 'diag_captureSlowFrame ["total", ${slowMs / 1000}, 3, true, ${count}]'; uiSleep 10;`
    : `for "_i" from 1 to ${count} do {
        call compile "diag_captureFrameToFile 3";
        uiSleep 1;
    };`;
  return `
private _role = if (isDedicated) then {"server"} else {"client"};
private _supported = !((supportInfo "u:${capability}*") isEqualTo []);
private _scripts = diag_activeSQFScripts;
private _active = [];
{
    _x params ["_name","_file","_running","_line"];
    private _parts = _name splitString ": ";
    private _fn = _parts param [0, ""];
    if (count _fn > 96 || {(toLower _fn) find "_fnc_" < 1} || {(_name select [0,7]) == "<spawn>"}) then {_fn = ""};
    private _path = _file splitString "/\\";
    private _leaf = if (_path isEqualTo []) then {""} else {_path select ((count _path)-1)};
    if (_fn != "" || {_leaf != ""}) then {_active pushBack [_fn,_leaf,_running,_line]};
} forEach (_scripts select [0,256]);
private _assets = [];
private _objects = [];
private _seen = 0;
if (hasInterface && {!isNull player}) then {
    _objects = [player,vehicle player,cursorObject] + attachedObjects player;
    _objects append (player nearEntities [["CAManBase","LandVehicle","Air","Ship"],${radius}]);
    _objects append ((allSimpleObjects []) select {_x distance player <= ${radius}});
    _objects = (_objects arrayIntersect _objects) select {!isNull _x && {_x distance player <= ${radius}}};
    _seen = count _objects;
    {
        private _model = (getModelInfo _x) param [1,""];
        private _textures = (getObjectTextures _x) select {_x != "" && {_x select [0,1] != "#"}};
        private _materials = (getObjectMaterials _x) select {_x != "" && {_x select [0,1] != "#"}};
        _assets pushBack [_model,_textures select [0,32],_materials select [0,32]];
    } forEach (_objects select [0,64]);
};
uiSleep 0.5;
private _state = [_role,worldName,productVersion select 2,productVersion select 3,diag_frameNo,diag_fps,diag_fpsMin,diag_activeScripts,count _scripts,_seen,_supported,${count},${slowMs},${radius}];
diag_log text "[A3P] ${token} start";
${
  count
    ? `if (_supported${slowMs ? ' && {(productVersion select 2) >= 220}' : ''}) then {
    ${capture}
};`
    : ''
}
diag_log text "[A3P] ${token} end";
["profileState",_state] call AMT_log;
for "_i" from 0 to (count _active - 1) step 16 do {
    ["profileScripts",[_role,_active select [_i,16]]] call AMT_log;
};
for "_i" from 0 to (count _assets - 1) step 4 do {
    ["profileObjects",[_role,_assets select [_i,4]]] call AMT_log;
};
true`;
}
