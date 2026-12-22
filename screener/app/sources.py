"""Fact sources. Each returns a list of Fact(claim, source_url). No guessing, no scraping."""
from dataclasses import dataclass
import re
import phonenumbers
from phonenumbers import carrier, geocoder, number_type, PhoneNumberType

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
USERNAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


@dataclass
class Fact:
    claim: str
    source: str  # where the claim comes from


def _clean(value: str) -> str:
    return " ".join((value or "").split())


def display_name(first_name: str = "", last_name: str = "", name: str = "") -> str:
    parts = [_clean(first_name), _clean(last_name)]
    combined = " ".join(p for p in parts if p)
    return combined or _clean(name)


def phone_facts(raw: str, region: str = "US") -> list[Fact]:
    """Offline, free: validity, region, carrier (original assignment), line type."""
    try:
        num = phonenumbers.parse(raw, region)
    except phonenumbers.NumberParseException as e:
        return [Fact(f"Could not parse number: {e}", "phonenumbers")]
    if not phonenumbers.is_valid_number(num):
        return [Fact("Number is not valid for its region", "phonenumbers")]
    kind = PhoneNumberType.to_string(number_type(num)) if hasattr(PhoneNumberType, "to_string") else str(number_type(num))
    facts = [
        Fact(f"E.164 format: {phonenumbers.format_number(num, phonenumbers.PhoneNumberFormat.E164)}", "phonenumbers"),
        Fact(f"Line type: {kind}", "phonenumbers"),
    ]
    if loc := geocoder.description_for_number(num, "en"):
        facts.append(Fact(f"Number region: {loc}", "phonenumbers"))
    if car := carrier.name_for_number(num, "en"):
        facts.append(Fact(f"Original carrier: {car} (ported numbers may differ)", "phonenumbers"))
    return facts


def name_facts(first_name: str = "", last_name: str = "", name: str = "") -> list[Fact]:
    first = _clean(first_name)
    last = _clean(last_name)
    full = display_name(first, last, name)
    facts: list[Fact] = []
    if first:
        facts.append(Fact(f"First name provided: {first}", "user input"))
    if last:
        facts.append(Fact(f"Last name provided: {last}", "user input"))
    if full and (first or last or name):
        facts.append(Fact(f"Name used for official searches: {full}", "user input"))
    return facts


def username_facts(username: str = "") -> list[Fact]:
    alias = _clean(username)
    if not alias:
        return []
    facts = [Fact(f"Username/alias provided: {alias}", "user input")]
    if USERNAME_RE.fullmatch(alias):
        facts.append(Fact("Username/alias uses letters, digits, dots, underscores, or hyphens", "syntax check"))
    else:
        facts.append(Fact("Username/alias contains characters outside letters, digits, dots, underscores, or hyphens", "syntax check"))
    return facts


def email_facts(email: str = "") -> list[Fact]:
    addr = _clean(email).lower()
    if not addr:
        return []
    if not EMAIL_RE.fullmatch(addr):
        return [Fact("Email address is not a valid syntax", "syntax check")]
    local, _, domain = addr.partition("@")
    return [
        Fact(f"Email address provided: {addr}", "user input"),
        Fact(f"Email local part: {local}", "syntax check"),
        Fact(f"Email domain: {domain}", "syntax check"),
    ]


def official_search_links(
    name: str = "",
    first_name: str = "",
    last_name: str = "",
    username: str = "",
    email: str = "",
) -> list[Fact]:
    """Official public registries. Opened by you, in a browser. Results are NOT fetched or parsed here,
    so there is nothing to mis-match. Add API clients here once you've verified an endpoint's terms."""
    full = display_name(first_name, last_name, name)
    alias = _clean(username)
    addr = _clean(email)
    who = full or alias or addr
    nsopw = "Search the US National Sex Offender Public Website"
    pacer = "Search the PACER Case Locator for federal court records"
    if who:
        nsopw = f"{nsopw} for {who}"
        pacer = f"{pacer} for {who}"
    facts = [
        Fact(nsopw, "https://www.nsopw.gov/"),
        Fact(pacer, "https://pcl.uscourts.gov/search"),
        Fact("PACER account login and court links", "https://pacer.uscourts.gov/"),
    ]
    if addr and EMAIL_RE.fullmatch(addr.lower()):
        facts.append(Fact(f"Search PACER Case Locator using email {addr.lower()}", "https://pcl.uscourts.gov/search"))
    return facts


def collect_facts(
    phone: str,
    name: str = "",
    first_name: str = "",
    last_name: str = "",
    username: str = "",
    email: str = "",
) -> list[Fact]:
    return (
        phone_facts(phone)
        + name_facts(first_name, last_name, name)
        + username_facts(username)
        + email_facts(email)
        + official_search_links(name, first_name, last_name, username, email)
    )
