"""Summarize facts with a local llama server (OpenAI-compatible). Never judges risk.
Output is validated: every line must cite real fact numbers, or it is dropped."""
import os, re
import httpx
from .sources import Fact

LLAMA_URL = os.getenv("LLAMA_URL", "http://127.0.0.1:8080/v1/chat/completions")

SYSTEM = (
    "Restate the numbered facts as bullet points.\n"
    "Rules:\n"
    "- Output ONLY bullets, one per line, each starting with '- '.\n"
    "- Every bullet must end with the fact number(s) it uses, like [1] or [2][3].\n"
    "- Use only the facts given. No intro, no outro, no advice, no suggestions.\n"
    "- Never state or imply who the person is, their intent, or any risk level.\n"
    "- If something is not in the facts, do not mention it."
)

CITE = re.compile(r"\[(\d+)\]")


def render_facts(facts: list[Fact]) -> str:
    return "\n".join(f"[{i}] {f.claim}" for i, f in enumerate(facts, 1))


def validate(raw: str, facts: list[Fact]) -> list[dict]:
    """Keep only bullets whose citations all exist. Attach links for http sources."""
    items = []
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith(("- ", "* ", "• ")):
            continue
        nums = [int(n) for n in CITE.findall(line)]
        if not nums or any(n < 1 or n > len(facts) for n in nums):
            continue
        text = CITE.sub("", line[2:]).strip()
        if not text:
            continue
        cites = []
        for n in dict.fromkeys(nums):
            src = facts[n - 1].source
            cites.append({"n": n, "source": src, "url": src if src.startswith("https://") else None})
        items.append({"text": text, "cites": cites})
    return items


def fallback(facts: list[Fact]) -> list[dict]:
    return [
        {"text": f.claim, "cites": [{"n": i, "source": f.source, "url": f.source if f.source.startswith("https://") else None}]}
        for i, f in enumerate(facts, 1)
    ]


def summarize(facts: list[Fact]) -> dict:
    body = {
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": render_facts(facts)},
        ],
        "max_tokens": 300,
        "temperature": 0,
    }
    try:
        r = httpx.post(LLAMA_URL, json=body, timeout=120)
        r.raise_for_status()
        items = validate(r.json()["choices"][0]["message"]["content"], facts)
        if items:
            return {"items": items, "mode": "llm"}
    except Exception:
        pass
    return {"items": fallback(facts), "mode": "raw"}  # LLM down or output failed validation
