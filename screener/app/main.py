from fastapi import FastAPI, Query
from fastapi.staticfiles import StaticFiles
from dataclasses import asdict
from .sources import collect_facts
from .summarize import summarize

app = FastAPI(title="screener")


@app.get("/api/lookup")
def lookup(
    phone: str = Query(..., min_length=7, max_length=20),
    name: str = "",
    first_name: str = Query("", max_length=80),
    last_name: str = Query("", max_length=80),
    username: str = Query("", max_length=64),
    email: str = Query("", max_length=254),
):
    # In-memory only: nothing is written to disk. Disable uvicorn access logs (see run.sh) so the number isn't logged.
    facts = collect_facts(
        phone,
        name=name,
        first_name=first_name,
        last_name=last_name,
        username=username,
        email=email,
    )
    return {
        "facts": [asdict(f) for f in facts],
        "summary": summarize(facts),
        "caveat": "Carrier/region data is for the number's original assignment. Nothing here identifies a person. Official registry links open in your browser; results are not fetched here.",
    }


app.mount("/", StaticFiles(directory="web", html=True), name="web")
