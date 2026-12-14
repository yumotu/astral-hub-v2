"""Report Codex token counter deltas for one local session. Never print messages."""
import argparse
import json
from pathlib import Path

FIELDS = ("input_tokens", "cached_input_tokens", "output_tokens", "total_tokens")


def counters(source):
    with source.open("rb") as stream:
        for line in stream:
            if b'"token_count"' not in line:
                continue
            event = json.loads(line)
            payload = event.get("payload", {})
            if event.get("type") != "event_msg" or payload.get("type") != "token_count":
                continue
            info = payload.get("info")
            if not info:
                continue
            values = tuple(info["total_token_usage"][key] for key in FIELDS)
            if any(type(v) is not int or v < 0 for v in values):
                raise ValueError
            yield values


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session", type=Path)
    parser.add_argument("start", nargs="?", type=int)
    parser.add_argument("end", nargs="?", type=int)
    args = parser.parse_args()
    try:
        samples = list(counters(args.session))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        parser.error("用量未知，无法读取完整的本会话计数")
    if not samples:
        parser.error("用量未知，未找到累计计数")
    if args.start is None:
        print(len(samples))
        return
    start = args.start
    end = args.end if args.end is not None else len(samples)
    if not 1 <= start < end <= len(samples):
        parser.error("用量未知，请核对同一会话起止序号")
    for i in range(start, end):
        if any(a < b for a, b in zip(samples[i], samples[i - 1])):
            parser.error("用量未知，区间内累计计数重置")
    inp, cached, out, total = (a - b for a, b in zip(samples[end - 1], samples[start - 1]))
    if cached > inp or total != inp + out:
        parser.error("用量未知，计数口径不一致")
    print(f"{start}→{end} 输入 {inp}（含缓存 {cached}） 输出 {out} "
          f"合计 {total} 非缓存输入加输出 {inp - cached + out}")


if __name__ == "__main__":
    main()
