"""Поведенческий тест сетки окон _h3_static_phased_windows (правка 1196).

Функцию берём из патча студии (оба поколения ядер: comfy-patches и
comfy-patches-0.33), исполняем БЕЗ импорта ComfyUI (функция чистая) и
проверяем инварианты, нарушение которых давало «картинка меняется каждые
17 кадров»:

  • старты окон строго возрастают не менее чем на 5 токенов (нет дублей);
  • разрыв между соседними стартами не больше шага окна (length − overlap),
    т.е. соседние окна перекрываются не меньше нахлёста;
  • все окна целиком внутри клипа, последнее кончается ровно на последнем
    токене (иначе хвост клипа делает одно окно);
  • старты стоят на «родной» сетке H3: кратны 5 латентных токенов
    (5 токенов = 17 кадров), иначе границы попадают внутрь куска модели;
  • каждый внутренний токен покрыт минимум ДВУМЯ окнами — это и есть
    «нет одиноких зон», из-за которых швы шли чередой ~16–18 кадров;
  • картина границ меняется по номерам шага сэмплирования (фазы различны),
    иначе краевой брак стоит на одном месте всю диффузию (правка 1052).

Выход 0 — всё выполнено.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PATCHES = [
    ROOT / "install" / "comfy-patches" / "comfy_extras" / "nodes_context_windows.py",
    ROOT / "install" / "comfy-patches-0.33" / "comfy_extras" / "nodes_context_windows.py",
]

SRC_RE = re.compile(
    r"^def _h3_static_phased_windows\(.*?(?=^class |\Z)", re.S | re.M)


class Handler:
    def __init__(self, length: int, overlap: int, step: int = 0):
        self.context_length = length
        self.context_overlap = overlap
        self._step = step


def load_fn(path: Path):
    src = path.read_text(encoding="utf-8")
    m = SRC_RE.search(src)
    if not m:
        raise AssertionError(f"{path.name}: не найдена def _h3_static_phased_windows")
    ns: dict = {}
    exec(m.group(0), ns)  # noqa: S102 — исполняем свой код патча
    return ns["_h3_static_phased_windows"]


def latent_t(frames: int) -> int:
    """МиниMax H3: 5 кадров -> 2 токена, дальше +17 кадров = +5 токенов."""
    if frames <= 5:
        return 2
    return ((frames - 5) // 17) * 5 + 2


def check(path: Path) -> list[str]:
    fn = load_fn(path)
    bad: list[str] = []
    # пары (length, overlap) в кадрах — как даёт windowedH3Geometry в Refine
    for length_f, overlap_f in [(56, 39), (73, 39), (90, 56), (124, 73),
                                (141, 73), (192, 107), (243, 124)]:
        length = latent_t(length_f)
        overlap = min(latent_t(overlap_f), length - 5)
        stride = length - overlap
        for frames_f in [77, 125, 294, 510, 701, 1205, 2005, 3005]:
            num = latent_t(frames_f - (frames_f % 17))
            if num <= length:
                continue
            phases = set()
            for step in range(12):
                wins = fn(num, Handler(length, overlap, step), {})
                starts = [w[0] for w in wins]
                tag = f"{path.name} {length_f}/{overlap_f}к T={num} шаг={step}"
                phases.add(tuple(starts))
                if len(starts) < 2:
                    bad.append(f"{tag}: окно одно при T>length")
                for i, s in enumerate(starts):
                    if s + length > num or s < 0:
                        bad.append(f"{tag}: окно {s}..{s + length - 1} вне [0,{num - 1}]")
                    if i and s - starts[i - 1] < 5:
                        bad.append(f"{tag}: старты {starts[i - 1]}→{s} сблизились")
                    if i and s - starts[i - 1] > stride:
                        bad.append(f"{tag}: разрыв {s - starts[i - 1]} > нахлёста {stride}")
                    if i < len(starts) - 1 and s % 5:
                        bad.append(f"{tag}: старт {s} не на сетке 5 токенов")
                if wins[-1][-1] + 1 != num:
                    bad.append(f"{tag}: последнее окно кончается на {wins[-1][-1]}, нужно {num - 1}")
                cov = [0] * num
                for w in wins:
                    for t in w:
                        cov[t] += 1
                head, tail = wins[0][-1], wins[-1][0]
                inner = cov[head + 1:tail]
                if inner and min(inner) < 2:
                    bad.append(f"{tag}: токен покрыт {min(inner)} окном (одинокая зона)")
            # фаза обязана двигаться, только если интервалам есть куда
            # расти: при stride = 5 токенов каждый пятый токен и так граница
            # окна, «стоячего» слабого места нет по построению
            if stride > 5 and len(starts) > 2 and len(phases) < 2 and num > 2 * length:
                bad.append(f"{path.name} {length_f}/{overlap_f}к T={num}: "
                           f"границы окон не двигаются по шагам ({len(phases)} фаз)")
    return bad


def main() -> int:
    problems: list[str] = []
    for p in PATCHES:
        if not p.exists():
            problems.append(f"нет файла {p}")
            continue
        problems += check(p)
    if problems:
        print("ПРОВАЛ сетки окон:")
        for x in problems[:40]:
            print("  -", x)
        print(f"всего нарушений: {len(problems)}")
        return 1
    print("сетка окон: инварианты выполнены")
    return 0


if __name__ == "__main__":
    sys.exit(main())
