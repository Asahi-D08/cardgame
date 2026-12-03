import json
import re
from pathlib import Path

DATA_DIR = Path(__file__).resolve().parents[1] / "data"

PROMPT_PREFIX = (
    "chibi big-head anime character sprite, front facing standing pose, "
    "cute 2-head proportion, crisp pixel art, "
)

EXPECTED_SCENE_PARTICLES = {
    "sakura_slope": "sakura",
    "dusk_classroom": "dust",
    "traditional_shrine": "autumn",
    "akiba_street": "neon",
    "summer_beach": "sparkle",
    "snow_street": "snow",
    "fantasy_shrine": "holy",
    "cozy_room": "warm",
    "mystic_forest": "firefly",
    "neon_stage": "notes",
    "kazatsugahama_feathers": "feathers",
}

VALID_FACTIONS = {"key", "typemoon", "yuzusoft", "classic_gal", "anime"}
EXPECTED_RARITIES = ["N", "R", "SR", "SSR", "UR"]
RARITY_SCORE_BANDS = {
    "N": (60, 99),
    "R": (100, 119),
    "SR": (120, 139),
    "SSR": (140, 159),
    "UR": (160, 185),
}
EXPECTED_PACK_SPECS = [
    ("base", None, [1000, 500, 100, 10, 1], 50),
    ("key", "key", [1000, 500, 100, 10, 1], 80),
    ("typemoon", "typemoon", [1000, 500, 100, 10, 1], 80),
    ("yuzusoft", "yuzusoft", [1000, 500, 100, 10, 1], 80),
    ("classic_gal", "classic_gal", [1000, 500, 100, 10, 1], 80),
    ("anime", "anime", [1000, 500, 100, 10, 1], 80),
    ("rare", None, [0, 500, 120, 15, 2], 220),
    ("gold", None, [0, 0, 0, 10, 2], 600),
]
EXPECTED_TROPHY_CONDITIONS = [
    {"type": "packs_opened", "value": 1},
    {"type": "unique_cards", "value": 10},
    {"type": "unique_cards", "value": 25},
    {"type": "unique_cards", "value": 48},
    {"type": "first_rarity", "target": "SR"},
    {"type": "first_rarity", "target": "SSR"},
    {"type": "first_rarity", "target": "UR"},
    {"type": "faction_complete", "target": "key"},
    {"type": "faction_complete", "target": "typemoon"},
    {"type": "faction_complete", "target": "yuzusoft"},
    {"type": "faction_complete", "target": "classic_gal"},
    {"type": "faction_complete", "target": "anime"},
]
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")

COLOR_WORDS = {
    "white", "black", "red", "blue", "navy", "slate", "green", "teal", "cyan",
    "pink", "magenta", "purple", "violet", "lavender", "indigo", "plum", "burgundy",
    "yellow", "gold", "golden", "blonde", "blond", "amber", "orange", "apricot", "coral", "rose",
    "brown", "chestnut", "auburn", "hazel", "tan", "beige", "khaki", "cream", "bronze", "olive",
    "grey", "gray", "silver", "charcoal", "obsidian", "crimson", "garnet", "ruby", "dark",
    "emerald", "aqua", "sapphire", "mint", "sky", "denim", "lilac", "peach", "turquoise", "cobalt",
    "vermilion", "sage", "lime", "prussian", "platinum", "strawberry", "caramel", "honey", "ash",
}

_COLOR_ALT = "|".join(sorted(COLOR_WORDS, key=len, reverse=True))
# Match a clause where a color word precedes the primary `hair`/`haircut`/`hairstyle` noun
HAIR_COLOR_NOUN_RE = re.compile(
    rf"(?:^|,)\s*(?:(?!\bwith\b|\bhair(?:cut|style)?\b)[^,])*?"
    rf"(?<![a-z])(?:{_COLOR_ALT})(?![a-z])(?:(?!\bwith\b)[^,])*?\bhair(?:cut|style)?\b",
    re.IGNORECASE,
)
# Match a color word before `eye`/`eyes` within the same comma-separated clause
EYE_COLOR_NOUN_RE = re.compile(
    rf"(?<![a-z])(?:{_COLOR_ALT})(?![a-z])[^,]*?\beyes?\b",
    re.IGNORECASE,
)
# Match a color word before a core upper/full-body or lower-body garment noun within the same clause
OUTFIT_COLOR_NOUN_RE = re.compile(
    rf"(?<![a-z])(?:{_COLOR_ALT})(?![a-z])[^,]*?\b"
    r"(?:dress|minidress|sundress|shirt|sweatshirt|blouse|blazer|jacket|coat|"
    r"sweater|vest|top|kimono|kosode|plugsuit|leotard|tracksuit|skirt|miniskirt|hakama|"
    r"tunic|cloak|hoodie|robe|haori|armor|bodysuit|jumpsuit|overalls|poncho|uniform|apron)\b",
    re.IGNORECASE,
)
HELMET_OR_MASK_IDS = {
    "alphonse", "kyubey", "inosuke", "armstrong_fma", "hanami_jjk",
    "pochita", "jogo", "monokuma", "panda_jjk", "mista_jojo", "mechamaru", "dagon_jjk",
}


def _load_data():
    roster = json.loads((DATA_DIR / "roster.json").read_text(encoding="utf-8"))
    scenes = json.loads((DATA_DIR / "scenes.json").read_text(encoding="utf-8"))
    packs_cfg = json.loads((DATA_DIR / "packs.json").read_text(encoding="utf-8"))
    return roster, scenes, packs_cfg


def test_roster_scenes_and_packs_are_valid_and_consistent():
    roster, scenes, packs_cfg = _load_data()

    assert len(roster) == 786
    assert len(scenes) == 11
    assert len(packs_cfg["packs"]) == 8
    assert len(packs_cfg["trophies"]) == 12

    scene_ids = {s["id"] for s in scenes}
    rarity_counts = {"UR": 0, "SSR": 0, "SR": 0, "R": 0, "N": 0}
    seen_ids = set()

    required_roster_fields = {
        "id", "serial", "name", "enName", "work", "year",
        "faction", "rarity", "score", "scene", "traits",
        "quote", "bio", "prompt",
    }

    seen_serials = set()
    for idx, ch in enumerate(roster, 1):
        assert required_roster_fields.issubset(ch.keys()), f"Missing fields on {ch.get('id')}"
        assert ch["id"] not in seen_ids
        seen_ids.add(ch["id"])
        assert isinstance(ch["serial"], int) and 1 <= ch["serial"] <= len(roster)
        assert ch["serial"] not in seen_serials, f"Duplicate serial {ch['serial']} on {ch['id']}"
        seen_serials.add(ch["serial"])
        assert ch["name"].strip()
        assert ch["enName"].strip()
        assert ch["work"].strip()
        assert isinstance(ch["year"], int) and 1975 <= ch["year"] <= 2030
        assert ch["faction"] in VALID_FACTIONS
        assert ch["scene"] in scene_ids
        assert ch["rarity"] in rarity_counts
        rarity_counts[ch["rarity"]] += 1

        # Score must be an integer within the spec's exact rarity score band
        assert isinstance(ch["score"], int)
        low, high = RARITY_SCORE_BANDS[ch["rarity"]]
        assert low <= ch["score"] <= high, (
            f"{ch['id']} ({ch['rarity']}) score {ch['score']} outside [{low}, {high}]"
        )

        assert len(ch["traits"]) == 3
        for trait in ch["traits"]:
            assert set(trait.keys()) == {"label", "tier"}
            assert trait["label"].strip()
            assert trait["tier"] in {1, 2, 3, 4}
        assert ch["quote"].strip()
        assert ch["bio"].strip()
        assert len(ch["prompt"]) >= 30

    assert seen_serials == set(range(1, len(roster) + 1))
    assert rarity_counts == {"UR": 60, "SSR": 74, "SR": 153, "R": 213, "N": 286}
    shinku = next(ch for ch in roster if ch["id"] == "shinku")
    assert shinku["rarity"] == "UR"
    assert shinku["serial"] == 721
    assert shinku["quote"] == "我喜欢真红麻麻！"


def test_all_roster_prompts_have_prefix_and_explicit_hair_eye_outfit_colors():
    roster, _, _ = _load_data()
    by_id = {ch["id"]: ch for ch in roster}

    bare_uniform_patterns = [
        re.compile(r"\bafterlife school uniform\b", re.IGNORECASE),
        re.compile(r"\bHikarizaka school uniform\b", re.IGNORECASE),
        re.compile(r"\bdark witch outfit\b", re.IGNORECASE),
    ]

    for ch in roster:
        prompt = ch["prompt"]
        cid = ch["id"]
        assert prompt.startswith(PROMPT_PREFIX), f"{cid} prompt missing mandated prefix"

        body = prompt[len(PROMPT_PREFIX):]
        clauses = [c.strip() for c in body.split(",") if c.strip()]
        assert len(clauses) >= 3, f"{cid} prompt should have at least 3 comma-separated clauses"

        # Most characters specify explicit eye colors; blindfolded/masked ones may omit eyes
        if EYE_COLOR_NOUN_RE.search(body):
            before_eyes, after_eyes = re.split(r"\beyes?\b", body, maxsplit=1, flags=re.IGNORECASE)
            if cid not in HELMET_OR_MASK_IDS:
                assert HAIR_COLOR_NOUN_RE.search(before_eyes), (
                    f"{cid} prompt missing explicit `<color> ... hair` phrase: {body!r}"
                )
            outfit_words = set(re.findall(r"[a-z]+", after_eyes.lower()))
            assert len(outfit_words & COLOR_WORDS) >= 2, (
                f"{cid} outfit section has fewer than 2 explicit color words: {after_eyes!r}"
            )
            assert OUTFIT_COLOR_NOUN_RE.search(after_eyes), (
                f"{cid} outfit section missing `<color> ... <garment>` phrase: {after_eyes!r}"
            )
        else:
            assert OUTFIT_COLOR_NOUN_RE.search(body), (
                f"{cid} prompt missing `<color> ... <garment>` phrase: {body!r}"
            )

        for pat in bare_uniform_patterns:
            assert not pat.search(body), f"{cid} contains bare uncolored outfit phrase matching {pat.pattern}"

    # Spot-check reviewed characters Kanade, Madoka, Chitanda, and Shiroha
    kanade_prompt = by_id["kanade"]["prompt"].lower()
    assert "white school blazer" in kanade_prompt or "white blazer" in kanade_prompt
    assert "navy" in kanade_prompt
    assert "pleated skirt" in kanade_prompt
    assert "silver-white hair" in kanade_prompt
    assert "amber eyes" in kanade_prompt

    madoka_prompt = by_id["madoka"]["prompt"].lower()
    assert "magical girl dress" in madoka_prompt
    assert "soul gem" in madoka_prompt
    assert "pink hair" in madoka_prompt
    assert "red ribbons" in madoka_prompt
    assert "pink eyes" in madoka_prompt
    assert "pink shoes" in madoka_prompt

    chitanda_prompt = by_id["chitanda"]["prompt"].lower()
    assert "dark blue-gray neckerchief" in chitanda_prompt
    assert "red neckerchief" not in chitanda_prompt

    shiroha_prompt = by_id["shiroha"]["prompt"].lower()
    assert "white ribbon hair ornament with pink accent" in shiroha_prompt
    assert "black hairclip" not in shiroha_prompt


def test_scenes_exact_particle_mappings_and_required_fields():
    _, scenes, _ = _load_data()

    assert len(scenes) == 11
    seen_scene_ids = [s["id"] for s in scenes]
    assert len(seen_scene_ids) == len(set(seen_scene_ids)), "Duplicate scene IDs found"

    actual_mapping = {s["id"]: s["particle"] for s in scenes}
    assert actual_mapping == EXPECTED_SCENE_PARTICLES

    required_scene_fields = {"id", "name", "particle", "palette", "prompt"}
    for scene in scenes:
        assert required_scene_fields.issubset(scene.keys()), f"Missing fields on scene {scene.get('id')}"
        assert scene["name"].strip()
        assert isinstance(scene["palette"], list) and len(scene["palette"]) == 3
        for hex_color in scene["palette"]:
            assert HEX_COLOR_RE.match(hex_color), f"Invalid hex color {hex_color!r} in scene {scene['id']}"
        assert isinstance(scene["prompt"], str) and len(scene["prompt"].strip()) >= 30


def test_rarities_packs_and_trophies_integrity():
    _, _, packs_cfg = _load_data()

    # 1. Verify 5 rarity definitions (N, R, SR, SSR, UR) in rank order 0..4 and required fields
    rarities = packs_cfg["rarities"]
    assert len(rarities) == 5
    assert [r["key"] for r in rarities] == EXPECTED_RARITIES
    assert [r["rank"] for r in rarities] == [0, 1, 2, 3, 4]

    required_rarity_fields = {"key", "label", "rank", "short", "color", "gradient"}
    for rarity in rarities:
        assert required_rarity_fields.issubset(rarity.keys())
        assert rarity["label"].strip()
        assert rarity["short"] == rarity["key"]
        assert HEX_COLOR_RE.match(rarity["color"])
        assert isinstance(rarity["gradient"], list) and len(rarity["gradient"]) == 2
        for grad_color in rarity["gradient"]:
            assert HEX_COLOR_RE.match(grad_color)

    # 2. Verify exact 8 pack IDs, factions, weights, prices, and required visual fields
    packs = packs_cfg["packs"]
    assert len(packs) == 8
    pack_ids = [p["id"] for p in packs]
    assert pack_ids == [spec[0] for spec in EXPECTED_PACK_SPECS]

    required_pack_fields = {
        "id", "name", "subtitle", "faction", "weights",
        "cardsMin", "cardsMax", "price", "sky", "accent", "emblem",
    }
    actual_pack_specs = []
    for pack in packs:
        assert required_pack_fields.issubset(pack.keys()), f"Missing fields on pack {pack.get('id')}"
        assert pack["name"].strip()
        assert pack["subtitle"].strip()
        assert isinstance(pack["cardsMin"], int) and isinstance(pack["cardsMax"], int)
        assert 1 <= pack["cardsMin"] <= pack["cardsMax"] <= 5
        if pack["id"] in {"base", "gold"}:
            assert (pack["cardsMin"], pack["cardsMax"]) == (1, 1)
        else:
            assert 3 <= pack["cardsMin"] <= pack["cardsMax"] <= 5
        assert isinstance(pack["sky"], list) and len(pack["sky"]) == 3
        for sky_color in pack["sky"]:
            assert HEX_COLOR_RE.match(sky_color)
        assert HEX_COLOR_RE.match(pack["accent"])
        assert pack["emblem"].strip()
        actual_pack_specs.append((pack["id"], pack["faction"], pack["weights"], pack["price"]))

    assert actual_pack_specs == EXPECTED_PACK_SPECS

    # 3. Verify 12 trophies, unique trophy IDs, required fields, and exact 12 condition specs
    trophies = packs_cfg["trophies"]
    assert len(trophies) == 12
    trophy_ids = [t["id"] for t in trophies]
    assert len(trophy_ids) == len(set(trophy_ids)), "Duplicate trophy IDs found"

    pack_id_set = set(pack_ids)
    required_trophy_fields = {
        "id", "name", "desc", "icon", "condition", "rewardExp", "rewardPackId",
    }

    for trophy in trophies:
        assert required_trophy_fields.issubset(trophy.keys()), f"Missing fields on trophy {trophy.get('id')}"
        assert trophy["id"].strip()
        assert trophy["name"].strip()
        assert trophy["desc"].strip()
        assert trophy["icon"].strip()
        assert isinstance(trophy["rewardExp"], int) and trophy["rewardExp"] > 0
        assert trophy["rewardPackId"] in pack_id_set

    def _cond_sort_key(cond: dict) -> tuple:
        return (cond.get("type", ""), str(cond.get("value", "")), str(cond.get("target", "")))

    actual_conditions = sorted((t["condition"] for t in trophies), key=_cond_sort_key)
    expected_conditions = sorted(EXPECTED_TROPHY_CONDITIONS, key=_cond_sort_key)
    assert actual_conditions == expected_conditions
