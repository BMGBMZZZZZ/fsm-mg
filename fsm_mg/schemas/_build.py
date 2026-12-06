"""Generator of case / template / batch .schema.json (run: python -m fsm_mg.schemas._build).

The JSON files are the contract handed to the front-end panel; this script is the single source
that writes them, so that the per-kind event variants and the template block shared by case and
template stay identical. tests/test_m6.py checks that the committed files equal the output of
this script and that every default equals the Python dataclass default.
"""
from __future__ import annotations

import json
from pathlib import Path

D = "https://json-schema.org/draft/2020-12/schema"
BASE = "https://github.com/BMGBMZZZZZ/fsm-mg/schemas/"
COMMENT = {"^_": {"description": "注释键（comment），以 _ 开头，程序忽略"}}
PU = {"type": "number", "minimum": 0, "maximum": 1, "x-unit": "pu"}
SOC_SYMBOLS = ["SOC_min", "SOC_max", "SOC_isl", "SOC_bs", "SOC_restore"]
CONTRACT_VERSION = 2     # keep equal to fsm_mg.schema.CONTRACT_VERSION (tests/test_m6.py)
VERSION = {"type": "integer", "minimum": 1, "maximum": CONTRACT_VERSION, "title": "契约版本",
           "description": "可选。前端写入它所依据的契约版本；高于本程序支持的版本时报错并提示升级"}
PRESET_IDS = [f"{g}__{i}" for g in ("grid_first", "reserve_first", "storage_first")
              for i in ("cycle_charging", "load_following")]


def num(title, unit, default=None, **kw):
    out = {"type": "number", "title": title, "x-unit": unit, **kw}
    if default is not None:
        out["default"] = default
    return out


def pu(title, default=None, **kw):
    out = {**PU, "title": title, **kw}
    if default is not None:
        out["default"] = default
    return out


def obj(title, props, required=(), group=None, cross=None, **kw):
    out = {"type": "object", "title": title, "properties": props, "patternProperties": COMMENT,
           "additionalProperties": False}
    if required:
        out["required"] = list(required)
    if group:
        out["x-group"] = group
    if cross:
        out["x-cross-field"] = cross
    out.update(kw)
    return out


# ------------------------------------------------------------------ template (shared)
def template_def() -> dict:
    g_def = ["bess.discharge", "grid.import", "gen", "bess.charge_from_grid"]
    g_sur = ["bess.charge", "grid.export", "bess.charge_from_grid"]
    # x-ordered (v0.21, M8): annotation for the panel -- the order of the items is the dispatch order (drag list),
    # unlike e.g. disabled_rules (check boxes). Validators ignore it; the contract version is unchanged.
    chain = lambda acts, title: {"type": "array", "title": title, "items": {"enum": acts},  # noqa: E731
                                 "uniqueItems": True, "x-ordered": True}
    gate_val = {"anyOf": [{"type": "number", "minimum": 0, "maximum": 1}, {"enum": SOC_SYMBOLS}],
                "description": "SOC 门槛：数值（pu）或符号参数（取 case 中对应值）"}
    return obj("分配模板（Dispatch template）", {
        "id": {"type": "string", "minLength": 1, "title": "模板 id", "default": "custom"},
        "chain": obj("分配链（每个模式、每个方向的动作次序）", {
            "G": obj("并网 G", {
                "deficit": chain(g_def, "缺额（deficit）动作次序"),
                "surplus": chain(g_sur, "盈余（surplus）动作次序")}),
            "I": obj("孤网 I（不得含电网动作）", {
                "deficit": chain(["bess.discharge", "gen"], "缺额动作次序"),
                "surplus": chain(["bess.charge"], "盈余动作次序")}),
        }, description="只有 G、I 有可分配资源；兜底（切非重要负荷 → 重要负荷缺供；弃电）固定，不写进模板"),
        "gate": obj("门槛（gate）：键为 动作 或 动作@模式", {}, additionalProperties=False,
                    patternProperties={
                        **COMMENT,
                        r"^bess\.discharge(@(G|I))?$": obj("放电下限", {"soc_min": gate_val}),
                        r"^bess\.charge(@(G|I))?$": obj("充电上限", {"soc_max": gate_val}),
                        r"^bess\.charge_from_grid(@G)?$": obj("并网回充目标", {"soc_max": gate_val}),
                    }),
        "gen_policy_I": {"enum": [None, "load_following", "cycle_charging"], "title": "孤网柴发策略",
                         "default": None, "description": "非 null 时覆盖 case 的 gen.policy_I"},
    }, cross=["bess.charge_from_grid 是后置动作，必须排在所在链的最后（templates.validate_template）",
              "I.deficit 中 gen 不得排在 bess.discharge 之前（构网储能为平衡节点）",
              "孤网策略为 cycle_charging（gen_policy_I 优先，否则 case 的 gen.policy_I）且有柴发时，I.surplus 须含 "
              "bess.charge（validation.cycle_charging_check，随 case 校验）"])


# ------------------------------------------------------------------ events
KIND_FIELDS = {
    "unplanned_islanding": ({}, []),
    "planned_islanding": ({"prep_h": num("预充窗口长度", "h", 4.0, minimum=0),
                           "grid_available_during": {
                               "type": "boolean", "title": "窗口内电网可用（必填）",
                               "description": "true：主动离网、电网健康（可推迟/取消，t_end 即回并，不计 T_enter）；"
                                              "false：上级计划停电，t_h 强制离网，t_end + T_enter 回并"}},
                          ["grid_available_during"]),
    "gen_unit_failure": ({"units": {"type": "integer", "minimum": 1, "title": "故障台数", "x-unit": "台",
                                    "default": 1}}, []),
    "bess_derate": ({"fraction": num("退出比例（P、E 同比）", "pu", exclusiveMinimum=0, exclusiveMaximum=1)},
                    ["fraction"]),
    "re_drop": ({"k": num("新能源出力系数", "pu", 1.0, minimum=0, maximum=1)}, ["k"]),
    "grid_derate": ({"import_max_mw": {"type": ["number", "null"], "minimum": 0, "title": "剩余下网容量",
                                       "x-unit": "MW"},
                     "export_max_mw": {"type": ["number", "null"], "minimum": 0, "title": "剩余上网容量",
                                       "x-unit": "MW"}}, []),
}
MODE_KINDS = ("unplanned_islanding", "planned_islanding")


def event_variant(kind: str, timed: bool, offset: bool) -> dict:
    extra, req = KIND_FIELDS[kind]
    props = {"kind": {"const": kind}}
    if timed:
        props["t_h"] = num("起始时刻", "h", minimum=0)
    if offset:
        props["offset_h"] = num("相对离网起点的偏移", "h", 0.0, minimum=0)
    props["dur_h"] = num("持续时间", "h", exclusiveMinimum=0)
    props.update(extra)
    return obj(kind, props, ["kind", *(["t_h"] if timed else []), "dur_h", *req])


def events_defs() -> dict:
    defs = {f"event_{k}": event_variant(k, True, False) for k in KIND_FIELDS}
    defs["event"] = {"title": "事件", "oneOf": [{"$ref": f"#/$defs/event_{k}"} for k in KIND_FIELDS],
                     "x-cross-field": ["离网事件之间不得重叠；离网事件不得落在计划离网的预充窗口内",
                                       "同时生效的设备事件数 ≤ max_device_events；同时生效的 bess_derate 比例之和 < 1"]}
    return defs


# ------------------------------------------------------------------ case
def case_schema() -> dict:
    defs = {"template": template_def(), **events_defs()}
    props = {
        "schema_version": VERSION,
        "horizon": obj("时间轴", {
            "step_h": {"enum": [1, 0.25], "title": "步长", "x-unit": "h", "default": 1.0},
            "hours": num("时长", "h", 8760.0, exclusiveMinimum=0),
        }, group="general"),
        "profiles": {"type": ["string", "null"], "title": "源荷曲线 CSV",
                     "description": "相对 case.json 的路径；列 pv_mw, wt_mw, load_imp_mw, load_non_mw，每行一个步长；"
                                    "行数少于 horizon.hours / step_h 时校验只警告（profiles_check），运行时报错",
                     "default": None},
        "bess": obj("储能（聚合等效）", {
            "p_mw": num("额定功率", "MW", minimum=0),
            "e_mwh": num("额定容量", "MWh", exclusiveMinimum=0),
            "soc0": pu("初始 SOC", 0.5), "soc_min": pu("SOC 下限", 0.1), "soc_max": pu("SOC 上限", 0.95),
            "soc_isl": pu("孤网预留 SOC_isl", 0.5), "soc_bs": pu("黑启动预留 SOC_bs", 0.15),
            "eta_ch": num("充电效率", "pu", 0.95, exclusiveMinimum=0, maximum=1),
            "eta_dis": num("放电效率", "pu", 0.95, exclusiveMinimum=0, maximum=1),
            "gf_headroom_mw": num("构网功率裕度（离网时储能为唯一构网电源，双向保留、不参与分配）", "MW", 0.0, minimum=0,
                                  description="I、B 态储能可分配功率 = 额定功率 ×（1 − 降额比例）− 本值；"
                                              "建议不小于最大单台柴发额定功率（覆盖 N-1 柴发跳机）。默认 0 = 不保留"),
        }, ["p_mw", "e_mwh"], group="bess",
            cross=["0 ≤ soc_min < soc_max ≤ 1", "soc_min ≤ soc0, soc_isl ≤ soc_max",
                   "gf_headroom_mw < p_mw（p_mw > 0 时）"]),
        "grid": obj("电网边界（PCC 等效）", {
            "p_import_max_mw": num("下网限值", "MW", minimum=0),
            "p_export_max_mw": num("上网限值", "MW", 0.0, minimum=0),
            "allow_export": {"type": "boolean", "title": "允许上网", "default": True},
            "t_enter_h": num("再并网延时 T_enter（IEEE 1547-2018 §4.10，默认 300 s）", "h", 300.0 / 3600.0,
                             minimum=0),
        }, ["p_import_max_mw"], group="grid"),
        "rated": obj("铭牌额定功率（v0.20，必填）", {
            "pv_mw": num("光伏额定功率（交流侧，逆变器额定 MWac，不是 MWp）", "MW", minimum=0),
            "wt_mw": num("风电额定功率", "MW", minimum=0),
            "load_imp_mw": num("重要负荷设计最大负荷", "MW", minimum=0),
            "load_non_mw": num("非重要负荷设计最大负荷", "MW", minimum=0),
        }, ["pv_mw", "wt_mw", "load_imp_mw", "load_non_mw"], group="rated",
           description="交付包元件登记 rated_MW 的唯一来源；引擎不使用。0 = 未安装。曲线最大值超过额定值即警告（与交付包自检 C04 同一容差 10⁻⁶ MW）",
           cross=["曲线最大值 ≤ 额定值（容差 10⁻⁶ MW），否则警告（rated_check），交付包 C04 不通过"]),
        "gen": obj("柴发（N 台同型）", {
            "p_unit_mw": num("单台额定功率", "MW", 0.0, minimum=0),
            "n_duty": {"type": "integer", "minimum": 0, "title": "常用台数", "x-unit": "台", "default": 0},
            "n_standby": {"type": "integer", "minimum": 0, "title": "备用台数（只替补故障常用机）", "x-unit": "台",
                          "default": 0},
            "p_min_pu": pu("最小负载率", 0.3),
            "allow_in_G": {"type": "boolean", "title": "并网时允许补缺", "default": True},
            "policy_I": {"enum": ["load_following", "cycle_charging"], "title": "孤网策略",
                         "default": "load_following"},
            "soc_set": pu("cycle_charging 充电目标 / 停机门槛", 0.8),
            "start_soc": pu("启机 SOC", 0.3), "stop_soc": pu("停机 SOC（load_following）", 0.5),
            "min_run_h": num("最小运行时间", "h", 1.0, minimum=0),
            "t_start_h": num("启动延时", "h", 0.0, minimum=0),
        }, group="gen",
            cross=["有柴发时：soc_min ≤ start_soc < stop_soc ≤ soc_max，start_soc < soc_set ≤ soc_max",
                   "有柴发且孤网策略为 cycle_charging（模板 gen_policy_I 优先）时，模板 I.surplus 须含 bess.charge"],
            allOf=[{"if": {"anyOf": [{"properties": {"n_duty": {"minimum": 1}}, "required": ["n_duty"]},
                                     {"properties": {"n_standby": {"minimum": 1}}, "required": ["n_standby"]}]},
                    "then": {"properties": {"p_unit_mw": {"exclusiveMinimum": 0}}, "required": ["p_unit_mw"]}}]),
        "loads": obj("非重要负荷切除与恢复", {
            "soc_restore": pu("恢复 SOC", 0.6), "soc_shed": pu("切除 SOC（回差校核用）", 0.2),
            "dsoc_min": pu("最小回差", 0.1), "t_off_min_h": num("最短停电时间", "h", 1.0, minimum=0),
        }, group="loads", cross=["soc_restore − soc_shed ≥ dsoc_min"]),
        "blackstart": obj("黑启动 B（M07–M10）", {
            "enabled": {"type": "boolean", "title": "启用（同时启用 SOC_bs 预留与 M11）", "default": False},
            "duration_h": num("黑启动时长 T_bs", "h", 1.0, exclusiveMinimum=0),
            "soc_min": {"type": ["number", "null"], "minimum": 0, "maximum": 1, "x-unit": "pu",
                        "title": "M07 所需最低 SOC（null = bess.soc_min）", "default": None},
            "stages": {"type": "integer", "minimum": 1, "title": "恢复分级数", "default": 4},
            "max_attempts": {"type": "integer", "minimum": 1, "title": "每次失电的尝试次数", "default": 1},
            "retry_interval_h": num("重试间隔", "h", 1.0 / 6.0, minimum=0),
            "k16_mode": {"enum": ["lookahead", "simple", "off"], "default": "lookahead",
                         "title": "M11 后的黑启动准入",
                         "description": "lookahead：预演 T_bs 内整个黑启动，任何一级功率或电量不足、或结束时 SOC 不高于 blackstart.soc_min 则等待；"
                                        "simple：当前步 P_RE ≥ P_imp（v0.3–v0.6）；off：不加条件"},
            "hold_h": {"type": ["number", "null"], "minimum": 0, "x-unit": "h", "default": None,
                       "title": "前瞻：M08 后孤网须再全额维持的时长（储能不低于 blackstart.soc_min）；null = 黑启动时长 duration_h"},
        }, group="blackstart",
            cross=["enabled 时：soc_min ≤ bess.soc_bs < bess.soc_isl；blackstart.soc_min ∈ [bess.soc_min, bess.soc_bs)"]),
        "template": {"title": "分配模板", "default": "storage_first__load_following", "oneOf": [
            {"enum": PRESET_IDS, "title": "预设 id"},
            {"type": "string", "pattern": r"\.json$", "title": "template.json 路径（相对 case.json）"},
            {"$ref": "#/$defs/template"}]},
        "events": {"type": "array", "title": "事件", "items": {"$ref": "#/$defs/event"}, "default": []},
        "disabled_rules": {"type": "array", "title": "关闭的规则", "uniqueItems": True, "default": [],
                           "items": {"enum": [f"M{i:02d}" for i in range(1, 12)]}},
        "max_device_events": {"type": "integer", "minimum": 0, "title": "同时生效的设备事件上限", "default": 1},
    }
    return {"$schema": D, "$id": BASE + "case.schema.json", "title": "fsm-mg case.json（Step 1 输入）",
            "description": "单位 MW / MWh / h / pu；储能放电为正、下网为正。只校验单字段；跨字段规则见各节 x-cross-field，"
                           "由 Python（config.validate_case 等）执行。",
            **obj("case", props, ["bess", "grid", "rated"]), "$defs": defs}


def template_schema() -> dict:
    t = template_def()
    t = {**t, "properties": {"schema_version": VERSION, **t["properties"]}}
    return {"$schema": D, "$id": BASE + "template.schema.json", "title": "fsm-mg template.json（分配模板）",
            **{k: v for k, v in t.items() if k != "title"}, "x-title": t["title"]}


def batch_schema() -> dict:
    defs = {"template": template_def()}
    for k in KIND_FIELDS:
        defs[f"spec_{k}"] = event_variant(k, False, k not in MODE_KINDS)
    props = {
        "schema_version": VERSION,
        "case": {"type": "string", "title": "基准 case.json 路径"},
        "weather": {"type": ["string", "null"], "title": "多年气象 CSV（year, pv_mw, wt_mw, load_imp_mw, load_non_mw）"},
        "scenarios": {"type": "array", "uniqueItems": True, "default": ["TMY"], "title": "场景",
                      "items": {"type": "string", "pattern": r"^(TMY|P\d+(\.\d+)?_(wind|solar|re)|Y\d{4})$"}},
        "stress": {"type": "array", "title": "压力窗口", "default": [], "items": obj("压力窗口", {
            "kind": {"enum": ["low_re", "heat"]}, "days": num("窗口长度", "d", exclusiveMinimum=0),
            "into": {"type": "string", "default": "TMY"}, "growth": num("负荷增长系数", "pu", exclusiveMinimum=0)},
            ["kind", "days"])},
        "pxx_pick": {"enum": ["nearest", "outward"], "default": "outward", "title": "Pxx 取年方式（v0.20，契约 2）",
                     "description": "nearest：取年电量最接近 Pxx 值的实际年；outward：大年（xx < 50）取不低于 Pxx 值的最近年、"
                                    "小年（xx > 50）取不高于 Pxx 值的最近年，P50 仍取最近。契约 2 起默认 outward；"
                                    "文件声明 schema_version = 1 且未写本键时按 nearest（契约 1 的规则）"},
        "tmy_weights": {"type": "object", "properties": {"pv_mw": {"type": "number", "minimum": 0},
                                                         "wt_mw": {"type": "number", "minimum": 0}},
                        "additionalProperties": False},
        "templates": {"default": "*", "oneOf": [{"const": "*"}, {"type": "array", "minItems": 1, "items": {
            "oneOf": [{"enum": PRESET_IDS}, {"$ref": "#/$defs/template"}]}}]},
        "events": obj("事件方案", {
            "mode": {"enum": ["none", "case", "deterministic", "sweep"], "default": "none"},
            "islanding": {"oneOf": [{"$ref": f"#/$defs/spec_{k}"} for k in MODE_KINDS]},
            "device": {"oneOf": [{"type": "null"}] + [{"$ref": f"#/$defs/spec_{k}"} for k in KIND_FIELDS
                                                      if k not in MODE_KINDS]},
            "sweep": obj("扫描", {"coarse_step_h": num("粗扫步长", "h", 24.0, exclusiveMinimum=0),
                                 "fine_step_h": num("细扫步长（默认 = 步长）", "h", exclusiveMinimum=0),
                                 "refine_top": {"type": "integer", "minimum": 0, "default": 3},
                                 "t_from": num("扫描起点", "h", 0.0, minimum=0),
                                 "t_to": {"type": ["number", "null"], "minimum": 0, "x-unit": "h"}}),
        }, allOf=[{"if": {"properties": {"mode": {"enum": ["deterministic", "sweep"]}}, "required": ["mode"]},
                   "then": {"required": ["islanding"]}}]),
        "max_combinations": {"type": "integer", "minimum": 1, "default": 2000, "title": "组合上限"},
        "window_min_h": num("拼接窗口最短长度", "h", 48.0, exclusiveMinimum=0),
        "package": obj("交付包 balance-output.v1 导出（§9.3，M7b）", {
            "export_top": {"type": "integer", "minimum": 0, "default": 3, "title": "每个（场景, 模板）导出的扫描最差组合数",
                           "description": "events.mode = sweep 时按 EENS、切负荷、最低 SOC 排序取前 export_top 个；"
                                          "deterministic / case 时导出该事件方案；基准总是导出"},
            "probability": {"type": "object", "title": "场景权重（按场景名）", "description": "未填：TMY 为 1.0，其余为 null",
                            "additionalProperties": {"type": ["number", "null"], "minimum": 0, "maximum": 1}},
            "curtail_split": {"default": "pro_rata", "title": "弃电分摊", "oneOf": [
                {"const": "pro_rata", "title": "按可用出力比例"},
                {"type": "array", "items": {"enum": ["PV", "WIND"]}, "minItems": 2, "maxItems": 2, "uniqueItems": True,
                 "title": "固定次序（先弃第一个）"}]},
        }, description="存在即导出到 <out>/package/<scenario_id>；不写则不导出"),
        "p_curves": obj("8760 h 有功功率表（§9.5，v0.20）", {
            "template": {"type": "string", "default": "reserve_first__load_following", "title": "采用的运行策略（分配模板 id）",
                         "description": "必须在 templates 之中；表里各场景都用这一个模板"},
            "worst_event": {"type": "boolean", "default": True, "title": "加一组最恶劣事件列 WORST_EVENT",
                            "description": "该模板下全部事件组合中按 EENS、切负荷、最低 SOC 取最恶劣的一个"},
            "curtail_split": {"default": "pro_rata", "title": "弃电分摊到 PV / WT", "oneOf": [
                {"const": "pro_rata", "title": "按可用出力比例"},
                {"type": "array", "items": {"enum": ["PV", "WIND"]}, "minItems": 2, "maxItems": 2, "uniqueItems": True,
                 "title": "固定次序（先弃第一个）"}]},
            "rep_min_dt_h": {"oneOf": [{"type": "number", "exclusiveMinimum": 0}, {"type": "null"}], "default": None,
                             "title": "运行方式代表时段的最短时长（h，v0.22）",
                             "description": "只作用于 p_curves_mode_reps.csv：短于此值的段不参与代表时段选取，"
                                            "某指标没有合格段时退回全部段并标 below_min_dt = 1；null = 不设门槛"},
        }, description="存在即输出 <out>/p_curves.csv：每小时一行，每组 7 列有功功率（发出为正、吸收为负）"
                       "+ 7 列状态（STATE、MIXED、ON_PV/WT/BESS/DG、SOC，v0.22），另出运行方式清单 "
                       "p_curves_modes.csv 与代表时段表 p_curves_mode_reps.csv（v0.22）；不写则输出与 v0.19 相同"),
    }
    return {"$schema": D, "$id": BASE + "batch.schema.json", "title": "fsm-mg batch.json（M5 组合枚举）",
            **obj("batch", props, ["case"]), "$defs": defs}


def build() -> dict[str, dict]:
    return {"case": case_schema(), "template": template_schema(), "batch": batch_schema()}


def dump(s: dict) -> str:
    return json.dumps(s, ensure_ascii=False, indent=1) + "\n"


if __name__ == "__main__":
    here = Path(__file__).parent
    for name, s in build().items():
        (here / f"{name}.schema.json").write_text(dump(s), encoding="utf-8")
        print("wrote", name)
