"""Named Obtainium exports. Only the single-link page is public."""
import json
import re
import sqlite3
from contextlib import closing, contextmanager
from html import escape
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

from . import config_manager as config

router = APIRouter()
SLUG = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
MICROG = "app.morphe.android.gms"
LEGACY_MICROG = "app.revanced.android.gms"


def current_package(package):
    return MICROG if package == LEGACY_MICROG else package


def read_selection(data):
    # Resolve pre-8.0 companion entries without rewriting stored links or settings.
    selection = json.loads(data)
    for entry in selection["apps"]:
        entry["package"] = current_package(entry["package"])
    return selection


def same_site(request: Request):
    # The portal permits CORS elsewhere. Keep share management on the dashboard origin.
    origin = request.headers.get("origin")
    if request.headers.get("sec-fetch-site", "same-origin") not in ("same-origin", "none") or (
        origin and urlsplit(origin).netloc.lower() != request.headers.get("host", "").lower()
    ):
        raise HTTPException(403, "Use the MorpheFlow dashboard to manage packages.")


admin = APIRouter(prefix="/api/obtainium-packages", dependencies=[Depends(same_site)])


class SharedApp(BaseModel):
    package: str
    name: str
    additionalSettings: str


class Selection(BaseModel):
    slug: str
    mode: Literal["edge", "github"]
    repo: str = ""
    apps: list[SharedApp]


@contextmanager
def database():
    folder = config.DATA_DIR / "state"
    folder.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(folder / "obtainium-packages.sqlite3")) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS shares (slug TEXT PRIMARY KEY COLLATE NOCASE, data TEXT NOT NULL)")
        yield db


def validate_slug(slug):
    if not SLUG.fullmatch(slug):
        raise HTTPException(400, "Use 1–64 letters, numbers, underscores or hyphens. Start with a letter or number.")


def serialize(selection):
    validate_slug(selection.slug)
    if selection.mode == "github" and not re.fullmatch(r"[\w-]+/[\w.-]+", selection.repo, re.ASCII):
        raise HTTPException(400, "Invalid GitHub repository.")
    packages = [current_package(a.package) for a in selection.apps]
    if not packages or len(packages) > 250 or len(set(packages)) != len(packages):
        raise HTTPException(400, "Choose between 1 and 250 distinct apps.")
    known = {app["package"] for app in config.get_apps_list()} | {MICROG}
    apps = []
    for app, package in zip(selection.apps, packages):
        if package not in known or not re.fullmatch(r"[\w.]+", package, re.ASCII):
            raise HTTPException(400, "An app is no longer configured. Refresh and try again.")
        if len(app.name) > 256 or len(app.additionalSettings) > 8192:
            raise HTTPException(400, "Invalid app configuration.")
        try:
            settings = json.loads(app.additionalSettings)
        except ValueError:
            settings = None
        allowed = {"apkFilterRegEx", "autoCheckForUpdates", "versionExtractionRegEx", "matchGroupToUse",
                   "includePrereleases", "fallbackToOlderReleases", "filterReleaseTitlesByRegEx",
                   "releaseTitleAsVersion", "sortMethodChoice", "versionSource",
                   "installedVersionMatch", "versionDetection"}
        from .portal import obtainium_settings
        if not isinstance(settings, dict):
            raise HTTPException(400, "Unsupported Obtainium settings.")
        if "intermediateLink" in settings:
            # Only accept the server's own ABI selector, not arbitrary nested
            # navigation rules in publicly shared app configurations.
            if (selection.mode != "edge" or
                    settings.pop("intermediateLink") != obtainium_settings(True)["intermediateLink"]):
                raise HTTPException(400, "Unsupported architecture selector.")
        if settings.keys() - allowed or any(not isinstance(v, (str, bool)) for v in settings.values()):
            raise HTTPException(400, "Unsupported Obtainium settings.")
        apps.append({"package": package, "name": app.name, "additionalSettings": json.dumps(settings)})
    return json.dumps({"mode": selection.mode, "repo": selection.repo if selection.mode == "github" else "", "apps": apps})


@admin.get("")
def list_shares():
    with database() as db:
        return [{"slug": slug, **read_selection(data)} for slug, data in db.execute("SELECT slug,data FROM shares ORDER BY slug")]


@admin.get("/{slug}/available")
def available(slug: str):
    validate_slug(slug)
    with database() as db:
        return {"available": db.execute("SELECT 1 FROM shares WHERE slug=?", (slug,)).fetchone() is None}


@admin.post("", status_code=201)
@admin.put("/{slug}")
def save_share(request: Request, body: Selection, slug: str | None = None):
    data = serialize(body)
    try:
        with database() as db:
            if request.method == "POST":
                db.execute("INSERT INTO shares VALUES (?,?)", (body.slug, data))
            elif db.execute("UPDATE shares SET slug=?, data=? WHERE slug=?", (body.slug, data, slug)).rowcount == 0:
                raise HTTPException(404, "Package no longer exists.")
    except sqlite3.IntegrityError:
        raise HTTPException(409, "This name is already taken.")
    return {"slug": body.slug}


@admin.delete("/{slug}")
def delete_share(slug: str):
    with database() as db:
        if not db.execute("DELETE FROM shares WHERE slug=?", (slug,)).rowcount:
            raise HTTPException(404, "Package no longer exists.")
    return {"deleted": True}


@router.api_route("/packages/{slug}", methods=["GET", "HEAD"], response_class=HTMLResponse)
def package_page(slug: str):
    from .portal import obtainium_install_id, obtainium_settings

    if not SLUG.fullmatch(slug):
        raise HTTPException(404, "Package not found.")
    with database() as db:
        row = db.execute("SELECT slug,data FROM shares WHERE slug=?", (slug,)).fetchone()
    if not row:
        raise HTTPException(404, "Package not found.")
    name, data = row
    selection = read_selection(data)
    apps = []
    for entry in selection["apps"]:
        pkg = entry.pop("package")
        repo = "MorpheApp/MicroG-RE" if pkg == MICROG else selection["repo"]
        install_id = pkg if pkg == MICROG else obtainium_install_id(pkg, config.get_last_patch_result(pkg))
        # Stored shares from older deployments must use the current build tracking
        # settings too. Do not alter the independently published MicroG companion.
        if pkg != MICROG:
            settings = json.loads(entry["additionalSettings"])
            settings.update(installedVersionMatch="off", versionDetection=False)
            if not repo:
                settings.update(obtainium_settings(auto_arch=True))
            else:
                settings.update(versionExtractionRegEx=r"(mf-[a-f0-9]{64}|[0-9][0-9a-zA-Z._-]*)$",
                                matchGroupToUse="1")
            entry["additionalSettings"] = json.dumps(settings)
        apps.append({
            **entry, "id": install_id, "preferredApkIndex": 0,
            "url": f"https://github.com/{repo}" if repo else f"/obtainium/{pkg}?format=html",
            "author": repo.split("/")[0] if repo else "MorpheFlow",
        })
    template = Path(__file__).with_name("share.html").read_text(encoding="utf-8")
    page = template.replace("{{slug}}", escape(name)).replace("{{apps}}", json.dumps(apps).replace("<", "\\u003c"))
    return HTMLResponse(page, headers={
        "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    })


router.include_router(admin)
