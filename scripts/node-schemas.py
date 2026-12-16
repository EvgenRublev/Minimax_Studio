#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""(правка 1387) Дамп схем нод ComfyUI для аудита генерационных графов
(scripts/audit-gen-graphs.mjs).

В отличие от прежней версии отдаёт не только имена входов, но и:
  * тип входа (Int/Float/Boolean/String/Combo/... и io.Custom("TYPE"));
  * статический список combo-опций и границы min/max/default;
  * типы выходов по слотам (для сверки типов ссылок);
  * спецификации подвходов DynamicCombo (имя + тип).
Разбирает оба стиля нод: V3 (io.Schema + io.*.Input) и legacy INPUT_TYPES.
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


def const(node):
    if isinstance(node, ast.Constant):
        return node.value
    return None


def lit_num(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        return node.value
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        v = lit_num(node.operand)
        return -v if v is not None else None
    return None


def const_str(node):
    v = const(node)
    return v if isinstance(v, str) else None


def enums_of(tree):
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


def dotted(node):
    parts = []
    n = node
    while isinstance(n, (ast.Attribute, ast.Call)):
        if isinstance(n, ast.Call):
            n = n.func
            continue
        parts.append(n.attr)
        n = n.value
    base = n.id if isinstance(n, ast.Name) else ""
    return ".".join([base] + list(reversed(parts))) if base else ".".join(reversed(parts))


def literal_options(node, enums):
    """Комбо-опции, если их можно достать статически; иначе None."""
    if isinstance(node, (ast.List, ast.Tuple)):
        vals = []
        for e in node.elts:
            v = const(e)
            if isinstance(v, str):
                vals.append(v)
            else:
                return None
        return vals
    if isinstance(node, ast.Attribute):
        key = dotted(node)
        if key in enums:
            return None
    return None


def parse_v3_input(call, enums, required, optional, dynamic, specs):
    func = call.func
    if not isinstance(func, ast.Attribute) or func.attr != "Input":
        return
    owner = dotted(func.value)
    kind = owner.split(".")[-1] if owner else ""
    # io.Custom("TYPE").Input(...) — фактический тип лежит в аргументе Custom.
    if isinstance(func.value, ast.Call) and owner.endswith("Custom") and func.value.args:
        arg = const_str(func.value.args[0])
        if arg:
            kind = arg
    name = const_str(call.args[0]) if call.args else None
    if not name:
        return
    kw = {k.arg: k.value for k in call.keywords if k.arg}
    opt = bool(isinstance(kw.get("optional"), ast.Constant) and kw["optional"].value is True)
    spec = {"kind": kind, "optional": opt}
    for key in ("default", "min", "max", "step"):
        if key in kw:
            v = lit_num(kw[key])
            if v is not None:
                spec[key] = v
    if kind == "Combo":
        opts = literal_options(kw.get("options"), enums) if "options" in kw else None
        if opts is not None:
            spec["options"] = opts
    if kind == "DynamicCombo":
        opts = []
        src = kw.get("options")
        if isinstance(src, (ast.List, ast.Tuple)):
            for el in src.elts:
                if isinstance(el, ast.Call) and len(el.args) >= 2:
                    key_node = el.args[0]
                    key = const_str(key_node)
                    if key is None and isinstance(key_node, ast.Attribute):
                        key = enums.get(dotted(key_node), dotted(key_node))
                    sub = []
                    for si in (el.args[1].elts if isinstance(el.args[1], (ast.List, ast.Tuple)) else []):
                        if isinstance(si, ast.Call):
                            parse_v3_input(si, enums, [], [], {}, sub)
                    opts.append({"key": key, "inputs": sub})
        dynamic[name] = opts
        if isinstance(specs, list):
            specs.append({"name": name, **spec})
        else:
            specs[name] = spec
        (optional if opt else required).append(name)
        return
    if isinstance(specs, list):
        specs.append({"name": name, **spec})
    else:
        specs[name] = spec
    (optional if opt else required).append(name)


def schema_of_v3(classdef, enums):
    for st in classdef.body:
        if not isinstance(st, ast.FunctionDef) or st.name != "define_schema":
            continue
        node_id = None
        inputs_list = None
        outputs_list = None
        is_output = False
        for call in ast.walk(st):
            if isinstance(call, ast.Call) and getattr(call.func, "attr", "") == "Schema":
                for k in call.keywords:
                    if k.arg == "inputs":
                        inputs_list = k.value
                    if k.arg == "outputs":
                        outputs_list = k.value
                    if k.arg == "node_id":
                        node_id = const_str(k.value)
                    if k.arg == "is_output_node":
                        is_output = bool(const(k.value))
            if isinstance(call, ast.Assign):
                for t in call.targets:
                    if isinstance(t, ast.Attribute) and t.attr == "node_id":
                        node_id = const_str(call.value)
                    if isinstance(t, ast.Attribute) and t.attr == "inputs":
                        inputs_list = call.value
                    if isinstance(t, ast.Attribute) and t.attr == "outputs":
                        outputs_list = call.value
        required, optional, dynamic, specs = [], [], {}, {}
        if isinstance(inputs_list, (ast.List, ast.Tuple)):
            for el in inputs_list.elts:
                if isinstance(el, ast.Call):
                    parse_v3_input(el, enums, required, optional, dynamic, specs)
        # legacy class-level OUTPUT_NODE
        for st2 in classdef.body:
            if isinstance(st2, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "OUTPUT_NODE" for t in st2.targets):
                if const(st2.value) is True:
                    is_output = True
        if not (required or optional or dynamic):
            return node_id, None, is_output
        output_types = None
        if isinstance(outputs_list, (ast.List, ast.Tuple)):
            output_types = []
            for el in outputs_list.elts:
                if isinstance(el, ast.Call) and getattr(el.func, "attr", "") == "Output":
                    owner_node = el.func.value
                    owner = dotted(owner_node)
                    if isinstance(owner_node, ast.Call) and owner.endswith("Custom") and owner_node.args:
                        arg = const_str(owner_node.args[0])
                        output_types.append(arg if arg else "?")
                    else:
                        output_types.append(owner.split(".")[-1] if owner else "?")
                else:
                    output_types.append("?")
        return node_id, {"required": required, "optional": optional, "dynamic": dynamic,
                         "inputs": specs, "output_types": output_types}, is_output
    return None, None, False


def parse_legacy_entry(key, val, specs, enums):
    """val: tuple-выражение (type, config) legacy INPUT_TYPES."""
    if not isinstance(val, (ast.Tuple, ast.List)) or len(val.elts) < 2:
        return
    typ = val.elts[0]
    cfg = val.elts[1]
    kind = None
    options = None
    if isinstance(typ, ast.Constant) and isinstance(typ.value, str):
        t = typ.value
        if t in ("INT", "FLOAT", "STRING", "BOOLEAN"):
            kind = t
    elif isinstance(typ, (ast.List, ast.Tuple)):
        opts = literal_options(typ, enums)
        if opts is not None:
            kind, options = "COMBO", opts
    elif isinstance(typ, ast.Name):
        # floatOrInt — примитив (число); imageOrLatent — ссылка, не примитив.
        kind = typ.id if typ.id in ("floatOrInt", "imageOrLatent") else None
    spec = {"kind": kind or "?", "optional": False}
    if options is not None:
        spec["options"] = options
    if isinstance(cfg, ast.Dict):
        for k, v in zip(cfg.keys, cfg.values):
            ks = const_str(k)
            if ks in ("default", "min", "max", "step"):
                n = lit_num(v)
                if n is not None:
                    spec[ks] = n
    specs[key] = spec


def schema_of_legacy(classdef, enums):
    for st in classdef.body:
        if not isinstance(st, ast.FunctionDef) or st.name != "INPUT_TYPES":
            continue
        ret = next((n for n in ast.walk(st) if isinstance(n, ast.Return) and isinstance(n.value, ast.Dict)), None)
        if ret is None:
            continue
        out = {"required": [], "optional": [], "dynamic": {}, "inputs": {}}
        for k, v in zip(ret.value.keys, ret.value.values):
            ks = const_str(k)
            if ks in ("required", "optional") and isinstance(v, ast.Dict):
                for kk, vv in zip(v.keys, v.values):
                    s = const_str(kk)
                    if not s:
                        continue
                    out[ks].append(s)
                    parse_legacy_entry(s, vv, out["inputs"], enums)
        # hidden inputs не проверяем
        outputs = None
        output_types = None
        for st2 in classdef.body:
            if isinstance(st2, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "RETURN_TYPES" for t in st2.targets):
                if isinstance(st2.value, (ast.Tuple, ast.List)):
                    outputs = len(st2.value.elts)
                    output_types = []
                    for el in st2.value.elts:
                        if isinstance(el, ast.Constant) and isinstance(el.value, str):
                            output_types.append(el.value)
                        elif isinstance(el, ast.Name):
                            output_types.append(el.id)
                        elif isinstance(el, ast.Attribute):
                            output_types.append(el.attr)
                        else:
                            output_types.append("?")
        out["outputs"] = outputs
        out["output_types"] = output_types
        return out
    return None


def mapping_keys(tree):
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
    for root in roots:
        for path in py_files(root):
            try:
                src = open(path, "r", encoding="utf-8", errors="replace").read()
                tree = ast.parse(src)
            except (SyntaxError, ValueError, OSError):
                continue
            if not re.search(r"NODE_CLASS_MAPPINGS|INPUT_TYPES|define_schema|node_id\s*=", src):
                continue
            enums = enums_of(tree)
            cls2key = {}
            for key, cls in mapping_keys(tree):
                cls2key.setdefault(cls, []).append(key)
                registered.add(key)
            for blk in re.finditer(r"NODE_CLASS_MAPPINGS[\s\S]{0,8000}", src):
                for k in re.finditer(r"['\"]([A-Za-z_][A-Za-z0-9_ ]*)['\"]\s*:", blk.group(0)):
                    registered.add(k.group(1).strip())
            for classdef in ast.walk(tree):
                if not isinstance(classdef, ast.ClassDef):
                    continue
                node_id, sch, is_out = schema_of_v3(classdef, enums)
                style = "v3"
                if not sch:
                    legacy = schema_of_legacy(classdef, enums)
                    if legacy:
                        sch, style = legacy, "legacy"
                if node_id:
                    registered.add(node_id)
                if not sch:
                    continue
                if style == "v3":
                    ot = sch.get("output_types")
                    sch["outputs"] = len(ot) if isinstance(ot, list) else None
                sch["output_node"] = is_out
                registered.add(classdef.name)
                keys = cls2key.get(classdef.name) or ([node_id] if node_id else [classdef.name])
                for key in keys:
                    registered.add(key)
                    if key not in reg:
                        reg[key] = {"file": path, "style": style, **sch}
    json.dump({"registered": sorted(registered), "schemas": reg}, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
