// Optional diagnostic pass. CBA calls both lists with [arguments, handle].
AMP_attach = {
    AMP_targets = createHashMap;
    AMP_wrapper = {
        private _ampRecord = AMP_targets get (_this select 1);
        private _ampNow = diag_tickTime;
        private _ampResult = _this call (_ampRecord select 1);
        private _ampCost = round ((diag_tickTime - _ampNow) * 1000000);
        private _ampStats = _ampRecord select 2;
        _ampStats set [0, (_ampStats select 0) + 1];
        _ampStats set [1, (_ampStats select 1) + _ampCost];
        _ampStats set [2, (_ampStats select 2) max _ampCost];
        if (!isNil "_ampResult") then {_ampResult}
    };
    {
        {
            if (_x isEqualType [] && {count _x == 6} && {(_x select 0) isEqualType {}} && {(_x select 5) isEqualType 0}) then {
                private _fn = _x select 0;
                private _id = _x select 5;
                private _stats = [0,0,0,_x select 1,toArray ((str _fn) select [0,160])];
                AMP_targets set [_id, [_x, _fn, _stats]];
                AMP_calls set [_id, _stats];
                _x set [0, AMP_wrapper];
            };
        } forEach (missionNamespace getVariable [_x, []]);
    } forEach ["CBA_common_eachFrameHandlerArray", "CBA_common_perFrameHandlerArray"];
};
AMP_detach = {
    {
        _y params ["_entry", "_fn"];
        if ((_entry select 0) isEqualTo AMP_wrapper) then {_entry set [0, _fn]};
    } forEach AMP_targets;
    AMP_targets = nil;
};
true
