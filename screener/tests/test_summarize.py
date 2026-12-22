from app.sources import Fact
from app.summarize import validate, fallback

F = [Fact("Line type: MOBILE", "phonenumbers"), Fact("Search NSOPW", "https://www.nsopw.gov/")]

def test_keeps_valid_and_links_https():
    out = validate("- Mobile line [1]\n- Registry search available [2]", F)
    assert len(out) == 2 and out[1]["cites"][0]["url"] == "https://www.nsopw.gov/"
    assert out[0]["cites"][0]["url"] is None

def test_drops_uncited_and_bad_numbers_and_chatter():
    raw = "Here is a summary:\n- No citation here\n- Bogus [9]\n- Zero [0]\n- Ok [1]"
    out = validate(raw, F)
    assert [i["text"] for i in out] == ["Ok"]

def test_multi_cite_dedup():
    out = validate("- Both [1][2][1]", F)
    assert [c["n"] for c in out[0]["cites"]] == [1, 2]

def test_fallback_covers_all():
    assert len(fallback(F)) == 2
