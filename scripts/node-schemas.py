#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""(правка 1271) Дамп СХЕМ нод ComfyUI для аудита графов студии (scripts/audit-gen-graphs.mjs).

Разбирает python-исходники через ast (без импорта torch/comfy — только синтаксис),
и печатает JSON:

  { "<class_type>": {
        "file": "...",
        "style": "v3" | "legacy",
        "required": [...], "optional": [...],
        "dynamic": { "<имя DynamicCombo>": [ {"key": "...", "inputs": [...]}, ... ] },
        "outputs": <число выходов или null>
    }, ... }

Ключ — то имя, под которым нода зарегистрирована (NODE_CLASS_MAPPINGS / node_id),
а не имя python-класса: у VHS класс LoadAudio зарегистрирован как VHS_LoadAudio.

Использование: python node-schemas.py <root> [<root> ...]
"""
import ast
import json
import os
import re
import sys

SKIP_DIRS = {"__pycache__"}


def py_files(root):
    if os.path.isfile(root):
        if root.endswith(".py"):
            yield root
        return
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")]
        for f in filenames:
            if f.endswith(".py"):
                yield os.path.join(dirpath, f)


def const_str(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def enums_of(tree):
    """UpscaleMode.SCALE_BY -> 'scale by multiplier' по всему модулю."""
    out = {}
    for cls in ast.walk(tree):
        if not isinstance(cls, ast.ClassDef):
            continue
        if not any((getattr(b, "id", None) == "Enum" or getattr(b, "attr", None) == "Enum") for b in cls.bases):
            continue
        for st in cls.body:
            if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
                v = const_str(st.value)
                if v is not None:
                    out[f"{cls.name}.{st.targets[0].id}"] = v
    return out


def key_of_option_arg(node, enums):
    """Ключ опции DynamicCombo: строка или Enum.MEMBER (значение по enums)."""
    s = const_str(node)
    if s is not None:
        return s
    if isinstance(node, ast.Attribute):
        full = f"{getattr(node.value, 'id', '')}.{node.attr}"
        return enums.get(full, full)
    return None


def parse_input_call(call, enums, required, optional, dynamic):
    """Один io.X.Input(...) в списке inputs."""
    f = call.func
    parts = []
    n = f
    while isinstance(n, (ast.Attribute, ast.Call)):
        if isinstance(n, ast.Call):
            n = n.func
            continue
        parts.append(n.attr)
        n = n.value
    base = getattr(n, "id", "") if isinstance(n, ast.Name) else ""
    kind = ".".join(reversed(parts[:-1])) if len(parts) >= 2 else ""
    if not (parts and parts[0] == "Input"):
        return
    name = const_str(call.args[0]) if call.args else None
    if name is None:
        return
    kw = {k.arg: k.value for k in call.keywords if k.arg}
    is_opt = isinstance(kw.get("optional"), ast.Constant) and kw["optional"].value is True

    if "DynamicCombo" in kind:
        opts = []
        options = kw.get("options")
        if isinstance(options, ast.List):
            for el in options.elts:
                if isinstance(el, ast.Call) and len(el.args) >= 2:
                    sub = []
                    for si in el.args[1].elts if isinstance(el.args[1], ast.List) else []:
                        if isinstance(si, ast.Call):
                            parse_input_call(si, enums, sub, [], {})
                    opts.append({"key": key_of_option_arg(el.args[0], enums), "inputs": sub})
        dynamic[name] = opts
        (optional if is_opt else required).append(name)
        return
    if kind.endswith("Autogrow") or "Autogrow" in kind:
        pref = const_str(kw.get("prefix")) if kw.get("prefix") is not None else None
        if pref:
            mx = kw.get("max").value if isinstance(kw.get("max"), ast.Constant) else 0
            mn = kw.get("min").value if isinstance(kw.get("min"), ast.Constant) else 0
            for i in range(int(mx)):
                (required if (not is_opt and i < int(mn)) else optional).append(f"{pref}{i}")
        return
    (optional if is_opt else required).append(name)


def v3_schema(classdef, enums):
    """inputs/outputs из define_schema -> io.Schema(...)."""
    for st in classdef.body:
        if not isinstance(st, ast.FunctionDef) or st.name != "define_schema":
            continue
        node_id = None
        inputs_list = None
        outputs_list = None
        for call in ast.walk(st):
            if isinstance(call, ast.Call) and getattr(call.func, "attr", "") == "Schema":
                for k in call.keywords:
                    if k.arg == "inputs":
                        inputs_list = k.value
                    elif k.arg == "outputs":
                        outputs_list = k.value
            if isinstance(call, ast.Assign):
                for t in call.targets:
                    if isinstance(t, ast.Attribute) and t.attr == "node_id":
                        node_id = const_str(call.value)
                    if isinstance(t, ast.Attribute) and t.attr == "inputs":
                        inputs_list = call.value
        required, optional, dynamic = [], [], {}
        if isinstance(inputs_list, ast.List):
            for el in inputs_list.elts:
                if isinstance(el, ast.Call):
                    parse_input_call(el, enums, required, optional, dynamic)
        outputs = len(outputs_list.elts) if isinstance(outputs_list, ast.List) else None
        return node_id, {"required": required, "optional": optional, "dynamic": dynamic, "outputs": outputs}
    return None, None


def legacy_schema(classdef):
    for st in classdef.body:
        if not isinstance(st, ast.FunctionDef) or st.name != "INPUT_TYPES":
            continue
        ret = next((n for n in ast.walk(st) if isinstance(n, ast.Return) and isinstance(n.value, ast.Dict)), None)
        if ret is None:
            continue
        out = {"required": [], "optional": [], "dynamic": {}, "outputs": None}
        for k, v in zip(ret.value.keys, ret.value.values):
            ks = const_str(k)
            if ks in ("required", "optional") and isinstance(v, ast.Dict):
                for kk in v.keys:
                    s = const_str(kk)
                    if s:
                        out[ks].append(s)
        for st2 in classdef.body:
            if isinstance(st2, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "RETURN_TYPES" for t in st2.targets):
                if isinstance(st2.value, ast.Tuple):
                    out["outputs"] = len(st2.value.elts)
        return out
    return None


def mapping_keys(tree):
    """NODE_CLASS_MAPPINGS: {'VHS_LoadAudio': LoadAudio} → [('VHS_LoadAudio','LoadAudio')]."""
    out = []
    for st in tree.body:
        if isinstance(st, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "NODE_CLASS_MAPPINGS" for t in st.targets):
            if isinstance(st.value, ast.Dict):
                for k, v in zip(st.value.keys, st.value.values):
                    ks = const_str(k)
                    if ks and isinstance(v, ast.Name):
                        out.append((ks, v.id))
    return out


def main():
    roots = sys.argv[1:]
    reg = {}
    registered = set()
    seen_files = 0
    for root in roots:
        for path in py_files(root):
            try:
                src = open(path, "r", encoding="utf-8", errors="replace").read()
                tree = ast.parse(src)
            except (SyntaxError, ValueError, OSError):
                continue
            seen_files += 1
            enums = enums_of(tree)
            cls2key = {}
            for key, cls in mapping_keys(tree):
                cls2key.setdefault(cls, []).append(key)
                registered.add(key)
            # паки, где маппинг собран не литеральным словарём (VHS, ControlNet):
            # имена всё равно видны в тексте блока NODE_CLASS_MAPPINGS
            for blk in re.finditer(r"NODE_CLASS_MAPPINGS[\s\S]{0,8000}", src):
                for k in re.finditer(r"['\"]([A-Za-z_][A-Za-z0-9_ ]*)['\"]\s*:", blk.group(0)):
                    registered.add(k.group(1).strip())
            for classdef in ast.walk(tree):
                if not isinstance(classdef, ast.ClassDef):
                    continue
                node_id, sch = v3_schema(classdef, enums)
                style = "v3"
                if not sch or not (sch["required"] or sch["optional"] or sch["dynamic"]):
                    legacy = legacy_schema(classdef)
                    if legacy and (legacy["required"] or legacy["optional"]):
                        sch, style = legacy, "legacy"
                if node_id:
                    registered.add(node_id)
                if not sch or not (sch["required"] or sch["optional"] or sch["dynamic"]):
                    continue
                registered.add(classdef.name)
                keys = cls2key.get(classdef.name) or ([node_id] if node_id else [classdef.name])
                for key in keys:
                    registered.add(key)
                    if key in reg:
                        continue
                    reg[key] = {"file": path, "style": style, **sch}
    json.dump({"files": seen_files, "registered": sorted(registered), "schemas": reg}, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
