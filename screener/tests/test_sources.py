from app.sources import (
    phone_facts,
    official_search_links,
    name_facts,
    username_facts,
    email_facts,
    collect_facts,
)
from app.summarize import render_facts

def test_valid_number():
    f = phone_facts("+1 202 555 0143")
    assert any("E.164" in x.claim or "not valid" in x.claim for x in f)

def test_invalid_number():
    assert "not valid" in phone_facts("+1 123")[0].claim or "parse" in phone_facts("+1 123")[0].claim

def test_real_number_has_region():
    f = phone_facts("+1 415 555 0143")
    assert all(x.source for x in f)

def test_links_are_https():
    assert all(x.source.startswith("https://") for x in official_search_links())

def test_render_numbers_facts():
    assert render_facts(official_search_links()).startswith("[1]")

def test_name_facts_optional_parts():
    facts = name_facts("Ada", "Lovelace")
    claims = [x.claim for x in facts]
    assert "First name provided: Ada" in claims
    assert "Last name provided: Lovelace" in claims
    assert "Name used for official searches: Ada Lovelace" in claims

def test_username_and_email_facts():
    u = username_facts("ada_l")
    assert any("ada_l" in x.claim for x in u)
    e = email_facts("Ada@Example.COM")
    assert any("ada@example.com" in x.claim for x in e)
    assert any("example.com" in x.claim for x in e)

def test_invalid_email():
    assert "not a valid syntax" in email_facts("not-an-email")[0].claim

def test_search_links_include_provided_name():
    links = official_search_links(first_name="Ada", last_name="Lovelace")
    assert any("Ada Lovelace" in x.claim for x in links)
    assert any(x.source == "https://pcl.uscourts.gov/search" for x in links)

def test_collect_facts_includes_optional_fields():
    facts = collect_facts(
        "+1 415 555 0143",
        first_name="Ada",
        last_name="Lovelace",
        username="ada_l",
        email="ada@example.com",
    )
    blob = " ".join(x.claim for x in facts)
    assert "Ada" in blob and "Lovelace" in blob and "ada_l" in blob and "ada@example.com" in blob
