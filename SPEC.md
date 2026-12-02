# Household Meal Planner: Specification

**Status:** Draft v1 · **Date:** 2026-10-12 · **Owner:** Omar

## 1. Overview

A self-hosted, web-first app, frameworks to embed your web app as a mobile app, that one household uses to plan **dinners** for the week and assign **who cooks** each dish. Meals come from one of two places:

1. **Suggest:** the user enters a protein and the ingredients to cook it with, a cooking-time budget, and optionally a side ingredient and what to cook it with. The app searches a short list of recipe sites and offers 3 main-dish options, then 3 side-dish options. The user ends up with at most one main and one side.
2. **Manual:** the user types what they plan to cook. Only the name is required.

From the week's plan the app derives a live, aggregated, editable **grocery list**.

### Goals
- Planning a week takes under 5 minutes, using defaults (cook schedule, recurring meals, copy last week, history).
- Everyone in the household can see tonight's dinner and who is cooking at a glance.
- The grocery list stays accurate as the plan changes, and two adults can use it at the same time.

### Non-goals (v1)
- Breakfast and lunch, or configurable meal slots
- Notifications or reminders of any kind
- Offline support (the app requires a connection)
- Dietary restrictions or allergy filtering
- Ratings, reviews or post-meal feedback
- Tracking who is attending each meal
- Pantry inventory or "hide staples" logic
- Multiple households, public sign-up, native app-store builds
- Swap-request workflows (adults just edit directly)

## 2. Users and roles

Single household, single tenant.

| Role | Can do | Auth |
|---|---|---|
| **Adult** | Everything: plan meals, assign cooks, edit the grocery list, manage settings and members, export data. Every adult is also an admin. | Username + password |
| **Kid** | Read-only: home screen, week view, recipe details, grocery list. Cannot be assigned as a cook. | Username + 4–6 digit PIN |

- The first account created at install time is an adult. After that, only adults can create, edit or remove members.
- **Removing a member** is a soft delete. Historical dinners keep showing their name. Their assignments on future dinners lose their cook and are flagged *No cook* in the UI, and their slots in the default cook schedule are cleared.
- At least one active adult must always exist. The UI blocks removing or demoting the last adult.

## 3. Core concepts and data model

All dinners are keyed by **local calendar date** in the household time zone, not by timestamp.

```
Household (singleton)
  name, timezone (IANA), weekStartDay (0–6), defaultServings (int)

User
  id, displayName, username, role: adult|kid,
  passwordHash (adults) | pinHash (kids), archivedAt?

CookSchedule
  weekday (0–6) -> userId?             -- default cook per weekday

Recipe                                  -- the household library
  id, source: web|manual|spoonacular, spoonacularId?, sourceKey?, title,
  dishType: main|side, readyInMinutes?, servings?,
  imageUrl?, sourceUrl?, notes?, isFavorite, archivedAt?,
  createdAt

RecipeIngredient
  recipeId, rawText, name, spoonacularIngredientId?,
  amount?, unit?, aisle?, position

Dinner
  id, date (unique), status: planned|eat_out|leftovers|unplanned,
  cookUserId?, cookManuallySet (bool),   -- one cook per night; only when planned
  servingsOverride?, recurringRuleId?, overridden (bool), notes?

Dish
  id, dinnerId, recipeId? , freeTextName?, role: main|side, position
  -- exactly one of recipeId / freeTextName

RecurringRule
  id, weekday, template (dishes: recipeId|freeTextName, role),
  startDate, endDate?, active

GroceryCheck
  weekStartDate, itemKey, checked, checkedAmountSnapshot, checkedBy, checkedAt

ManualGroceryItem
  id, weekStartDate, text, checked, createdBy

SearchCache
  queryHash, response (json), fetchedAt   -- TTL 1 hour; Tavily results as ordered {url, title}

SuggestSession
  id, inputsHash, lists {q1?, q2?} (ordered result URLs), createdAt   -- TTL 1 hour

RecipePageCache
  url, outcome: ok|no_recipe, recipe (json)?, expiresAt   -- 24 h; failed fetches aren't stored

SearchUsage
  month (YYYY-MM, UTC), credits           -- Tavily credits, counted by the app

ApiUsage
  date, pointsUsed, pointsLeft (from Spoonacular's response headers; parsing only)
```

`Recipe.sourceKey` is the normalized URL of the page a web pick came from, using its canonical link when that's on the same site (https, host without `www.`, no trailing slash, fragment or tracking parameters). It's unique and separate from the editable `sourceUrl`. `source: spoonacular` rows predate web search and are kept as they are; when a web pick's key matches one's `sourceUrl`, that row is reused and given the key.

### Dinner status rules
- `unplanned`: no dishes yet. Shown as an empty slot.
- `planned`: one or more dishes, each with an optional cook.
- `eat_out` / `leftovers`: no dishes and **no cook**. The night counts toward no one's load, and the default cook is cleared for that night.

### Dishes and cooks
- One dinner can have multiple dishes (typically one main plus sides). **There is one cook per night**, stored on the `Dinner`, not on each dish.
- The main dish should take in a protein and other ingredients the user wants to use in the dish. The side dish menu should do the same.
- When a night becomes `planned` (its first dish is added), its cook defaults to `CookSchedule[weekday]`. Any adult can change it, which sets `cookManuallySet = true`. "Use default cook" clears the flag and re-applies the schedule.
- If the cook schedule changes, future planned nights with `cookManuallySet = false` are updated. Past dinners and manually set cooks are left alone.
- Removing a night's last dish returns it to `unplanned` and clears its cook.
- The home card shows the night's cook.

## 4. Feature specs

### 4.1 Home ("Tonight-first")
- A hero card for **tonight**: dish names, images, the cook(s), ready time, and a link to each recipe's source.
  - If tonight is `eat_out` or `leftovers`, the card says so. If it's `unplanned`, adults see a "Plan tonight" call to action.
- Below the hero card are the remaining days of the current week as compact day cards.
- A banner appears if the **current or next week** has unplanned nights or planned nights without a cook ("Next week: 3 nights unplanned, 1 night without a cook"). Only nights from today on are counted.
- "Tonight" is computed in the household time zone.

### 4.2 Week view
- Mobile: a vertical list of 7 day cards, starting on the household's `weekStartDay`. Desktop (≥1024px): a 7-column grid.
- Previous/next week navigation, plus a "Today" jump.
- Tapping a day opens the **day editor**: add a dish (Suggest, Manual, or From library), reorder or remove dishes, set the night's cook, set the servings override, or mark the night Eat out / Leftovers.
- Week actions (adults only): **Copy last week**, **Grocery list**.

### 4.3 Suggest flow (web search)
**Inputs:**
- **Main:** a protein (free text with autocomplete from common proteins, required) and the ingredients to cook it with (0–3 chips, free text, e.g. "lemon", "garlic").
- **Side (optional):** one side ingredient (free text, e.g. "broccoli") and the ingredients to cook it with (0–3 chips). The side's chips need a side ingredient.
- Max cook time (minutes; presets 15/30/45/60 plus custom), shared by both dishes.

**How a row is searched.** Each dish runs up to two web searches (Tavily, §6) limited to the recipe sites:
- **q1** (only with extras): `"<ingredient> <extras…> dinner recipe"` for a main, `"… side dish recipe"` for a side.
- **q2**: the same without the extras.

Each search returns up to 20 result URLs, which are pinned to the row's search session for an hour. Listing pages (paths with `/category/`, `/collection/`, `/gallery/`, `/page/`, `/tag/` and the like) are skipped without being fetched. The app reads each result page's schema.org `Recipe` data (title, image, total time, servings, ingredient lines, category) and filters it locally. A result is offered only when:
- its page has recipe data and a **listed cook time** (total time, or prep plus cook). Recipes without a time are left out, since they can't be held to the budget;
- its category doesn't clearly say it's something else (a dessert or drink, or a side when looking for a main). Recipes with no category are kept;
- it passes the current relaxation step (below). "Mentions" means a whole-word, case-insensitive match in the ingredient lines, allowing a plural ("carrot" matches "2 carrots", but "ham" doesn't match "graham crackers").

**Step 1: pick a main.**
- Each card shows the image, title, ready time, the time-budget badge, and the recipe site's name linking to the page.
- **Show 3 more** continues down the pinned result lists from where the last page stopped, never repeating a recipe. A search session older than an hour has to be started again.
- Household library recipes with `dishType=main` that match the protein and time are shown first under the label "From your recipes", those mentioning more of the extras first. They cost no search credits, and they aren't repeated among the search results.

**Step 2: pick a side (only when a side ingredient was entered).**
- One row, searched like the main but as a side dish, with library matches first.
- Like the main, the row has **Show 3 more** and **Skip**. At most one main and one side are picked.

**Constraint relaxation.** Until 3 results are collected, the app walks these steps and labels every relaxed result with the reason:
1. Strict (q1): mentions the main ingredient and all its extras, within the time budget.
2. Without the extras (q2; only when there are any). Badge: "Without lemon, garlic", naming the extras the recipe's title and ingredients don't mention.
3. Time budget × 1.5, then × 2 (same q2 results, re-filtered; no new search). Badge: "35 min (over your 20 min)".
4. Any q2 result within × 2 time, whether or not it mentions the ingredient. Badge: "Similar to ‘tofu’".
5. If results are still empty, show "No matches for X. Try a different protein/ingredient or add it manually."

The time budget applies **per dish**, on the assumption that dishes are cooked in parallel. Each request reads at most 16 pages and stops after 12 seconds; unread results stay queued for **Show 3 more**.

**Commit.** After picking the main and side, a **Review** step shows each new pick's ingredients, servings, ready time and link, prefilled and editable. Saving stores each chosen recipe in the household library as the household's own copy (deduplicated by `sourceKey`, which the server derives from the picked page's URL; see §3 and §6), then creates `Dish` rows on that dinner with the default cook.

### 4.4 Manual entry
- Required: dish name and role (main or side).
- Optional: ingredients (one per line), source URL, ready time, notes, "Save to library" (on by default).
- On save, ingredient lines go through Spoonacular `POST /recipes/parseIngredients` to get a name, amount, unit, aisle and ingredient ID, so they can feed the grocery list. If parsing fails or the quota is exhausted, the raw lines are stored and appear unmerged under "Other".
- A dish saved without ingredients does not contribute to the grocery list.

### 4.5 Library, favorites and history
- The library lists all non-archived recipes. Search by title. Filter by main/side and favorites.
- Each recipe shows "Last made N days ago" (computed from past dinners) and a times-made count.
- Adults can star a recipe as a favorite.
- **Archive, never delete.** Archived recipes disappear from pickers and search but still resolve on past dinners.
- The "From library" picker in the day editor sorts favorites first, then least recently made, to discourage repeats.

### 4.6 Recurring meals
- A rule is a weekday plus a template of dishes (for example, every Tuesday: "Tacos" main + "Mexican rice" side), with a start date and an optional end date.
- When a week is first opened or generated, dinners for matching weekdays get dishes from the template, plus default cooks. They are linked via `recurringRuleId` with `overridden = false`.
- Editing that dinner in any way sets `overridden = true`.
- **Rule changes apply only to future, non-overridden instances.** Past dinners and overridden instances are never changed.
- Deactivating a rule removes its future non-overridden instances. Overridden instances stay.
- Precedence when filling an empty night: recurring rule first, then Copy last week (which only fills nights still empty).

### 4.7 Copy last week
- Copies dishes and the night status (eat out, leftovers) from the previous week into the **empty, non-past** nights of the target week. It never overwrites existing dinners.
- Cooks are reset to the current default schedule rather than copied, since the schedule may have changed.
- A toast reports the result: "Filled 5 nights; skipped 2 already planned."

### 4.8 Grocery list
**Scope:** one list per planning week (`weekStartDate`). It covers all `planned` dinners in that week, including days that have already passed.

**Live derivation.** The list is computed on read from the week's dishes, so it is never stored as a snapshot. The only persisted state is check-offs (`GroceryCheck`) and manual items (`ManualGroceryItem`).

**Scaling.** Each dish's ingredients are scaled by `(dinner.servingsOverride ?? household.defaultServings) / recipe.servings`. If a recipe has no servings value, no scaling is applied.

**Aggregation.**
1. Group by `spoonacularIngredientId`. Unparsed lines fall back to their normalized lowercase name.
2. Within a group, bucket amounts by dimension: **mass**, **volume** or **count/other unit**.
3. Sum within each bucket after converting to a canonical unit (g, ml), then display in friendly units (e.g. 1.5 lb, 3 cups).
4. When buckets can't convert into each other, list them together: **"Onion: 2 whole + 1 cup chopped"**.
5. Each item expands to show its source dishes and per-dish amounts.
6. Group items by Spoonacular `aisle`, falling back to "Other".
7. Pantry staples (salt, oil, etc.) are **always included**, with no special handling.

**Check-offs.** These are keyed by `itemKey = ingredientId|name + bucket` and store a snapshot of the amount at the time of checking.
- If the needed amount later **increases** beyond the snapshot, the item reappears unchecked with a note: "+1 onion needed since you checked this".
- If an item drops out of the plan entirely: unchecked items vanish, and checked items move to a collapsed **"No longer needed (already bought)"** section.

**Manual items.** Free-text, per week, checkable, and deletable by adults.

**Permissions.** Only adults can check items or add them. Kids can view the list.

**Week-start changes.** If `weekStartDay` changes, check-offs and manual items for the current and future weeks are re-keyed to the new week boundaries where possible. Before saving, the settings screen warns: "Grocery check-offs for this week may reset."

### 4.9 Past weeks are read-only
- A week is **past** when its last day is before today in the household time zone. Past weeks render read-only.
- Within the current week, earlier days stay editable, for example to record that the family actually ate out.
- Any adult can **Unlock** a past week behind a confirmation dialog. The unlock lasts for that session only and is logged (who and when).

### 4.10 Settings (any adult)
- Household name, time zone, week start day, default servings
- Default cook schedule (weekday to adult, or none)
- Members: add, edit, reset password or PIN, archive
- Recurring rules
- Recipe search meter: Tavily credits used this month, as counted by the app
- Ingredient parsing meter: Spoonacular points used and left today, from the API response headers
- **Export all data as JSON** (download)

## 5. Real-time sync
- Every mutation publishes an event (`dinner.updated`, `grocery.checked`, etc.) carrying the affected week.
- Clients hold an **SSE** connection (`GET /api/events`) and refetch the affected week or list when an event arrives. The UI applies changes optimistically.
- The app runs as a single instance on a home server, so an in-process event emitter is sufficient. If it ever runs as more than one instance, switch to Postgres `LISTEN/NOTIFY`.
- Conflicts resolve as **last write wins** at the row level (dish, check). Checking a grocery item is idempotent.
- The client reconnects with backoff and does a full refetch after reconnecting.

## 6. External services

### Recipe search (Tavily)
- The API key is set in the **`TAVILY_API_KEY` env var** and used **server-side only**. It is never sent to the browser. Dev and tests use fixtures unless `TAVILY_LIVE=1`.
- Each search is `POST /search` with `search_depth=basic` (1 credit), `max_results=20` and `include_domains` set to the recipe sites: `RECIPE_SITES` (comma-separated), or by default bbcgoodfood.com, budgetbytes.com, recipetineats.com, skinnytaste.com, pinchofyum.com, themediterraneandish.com, cafedelites.com, delish.com and loveandlemons.com (decision 62).
- **Caching:** results are cached for **1 hour** (`SearchCache`) as the ordered `{url, title}` list only, keyed by the query and the site list. Identical searches in flight share one request.
- **Credits:** each uncached search adds the credits Tavily reports to `SearchUsage` for the UTC month. This is the app's own count; Tavily's dashboard has the real balance. Below a tenth of `TAVILY_MONTHLY_CREDITS` (default 1,000) left, the suggest flow warns.
- **Errors:** HTTP 432/433 (plan or usage limit) fall back to **library-only matches** with a banner. 429 says when to try again (`Retry-After`). A refused key (401), other errors and timeouts (8 s) show a retry button. None of them block manual entry.

### Recipe pages
- Result pages are fetched only from **https on port 443, on the recipe sites (or their subdomains), at public IP addresses**. The address check happens when the socket connects, every DNS answer must be public, redirects (at most 3) are re-checked at each hop, bodies are capped at 2 MB, and each page has 6 seconds.
- Each page's schema.org `Recipe` JSON-LD is read and clipped to the Review step's limits. Pages are cached in `RecipePageCache` for 24 hours when read (with or without a recipe). Failed fetches aren't stored, so a retry tries them again; within one request a failed page isn't fetched twice.
- When every page a request looked at failed to load, the row says "The recipe sites aren't responding." with a retry that reads them again, rather than "No matches".
- **Library persistence:** ingredients, servings, ready time and source URL are stored as the **household's own copy**, which an adult confirms or edits in the Review step (§4.3). Images are hotlinked rather than downloaded. Cooking instructions are **not** stored; cards and saved recipes link to the page, credited with the site's name.

### Ingredient parsing (Spoonacular)
- The API key is set in the **`SPOONACULAR_API_KEY` env var** and used server-side only. Dev and tests use a built-in parser unless `SPOONACULAR_LIVE=1`.
- **Quota:** the server reads `X-API-Quota-Used` and `X-API-Quota-Left` from each response and records them in `ApiUsage`. When the quota is exhausted (HTTP 402), ingredient parsing is deferred to a background retry the next day.

## 7. Technical architecture

| Concern | Choice |
|---|---|
| Framework | Next.js (App Router, TypeScript), `output: "standalone"` |
| DB | PostgreSQL 16 |
| ORM / migrations | Drizzle (drizzle-kit), migrations run on container start |
| Auth | Custom: argon2id hashes, httpOnly secure session cookie (90-day rolling), server-side session table |
| Real-time | SSE route handler and in-process emitter |
| PWA | Web app manifest and minimal service worker (installability only; **no offline caching**) |
| UI | Tailwind CSS + shadcn/ui. Mobile-first, accessible tap targets (≥44px), light and dark themes |
| Units | A small conversion table in the app for mass and volume. No density-based conversions. |
| Tests | Vitest unit tests for aggregation, scaling, relaxation and recurrence. Playwright for the main flows. |

### Deployment
- `docker-compose.yml` with three services: `app`, `db` (Postgres, volume-backed) and `backup` (nightly `pg_dump`, keeping the last 14 dumps on a mounted NAS path).
- **Remote access via Tailscale.** The server is reachable only on the tailnet. HTTPS uses Tailscale MagicDNS certificates (`tailscale serve` or `tailscale cert` with a reverse proxy), which PWA install and secure cookies require. Each household phone runs the Tailscale app. No ports are exposed to the internet.
- Env vars: `DATABASE_URL`, `SESSION_SECRET`, `TAVILY_API_KEY`, `SPOONACULAR_API_KEY`, `TZ` (the household time zone is still stored in the DB); optional `TAVILY_LIVE`, `SPOONACULAR_LIVE`, `TAVILY_MONTHLY_CREDITS`, `RECIPE_SITES`.

### Security
- Login rate limiting: 5 failed attempts per username per 15 minutes, then a temporary lockout. This matters most for short kid PINs.
- Authorization is enforced server-side for every mutation (adult role required). Kid sessions are read-only.
- Even though the app is tailnet-only, it still uses CSRF protection (SameSite=Lax cookies plus an origin check).

## 8. Edge cases (summary)

| Case | Behavior |
|---|---|
| Fewer than 3 search matches | Relaxation ladder with labeled badges (§4.3) |
| Search credits used up | Library-only suggestions; manual entry still works |
| Recipe sites down | "The recipe sites aren't responding." with a retry; library and manual entry still work |
| Result page without recipe data or cook time | Skipped |
| Spoonacular quota exhausted | Ingredient parsing deferred to the next day |
| Plan changes after shopping | Live list; increases resurface; removed bought items go to "No longer needed" |
| Mixed units that can't merge | Listed side by side, never guessed |
| Recipe missing servings | No scaling |
| Manual dish without ingredients | Contributes nothing to the list |
| Member removed | History keeps their name; future dishes lose their cook and are flagged "No cook"; schedule slots cleared |
| Last adult removal | Blocked |
| Recipe archived | Hidden from pickers; past dinners still resolve |
| Recurring rule edited | Only future, non-overridden instances change |
| Schedule edited | Only future dishes whose cook wasn't set manually change |
| Eat out / leftovers night | No dishes, no cook |
| Week start day changed | Weeks re-window; grocery check-offs may reset (warned) |
| Past week edit | Read-only; adults can unlock with a confirmation (logged) |
| Two adults edit the same dish | Last write wins; SSE refreshes the other client |
| DST or time zone | Dates stored as local `DATE`; "today" computed in the household time zone |
| Same recipe chosen twice | Library deduplicates by `sourceKey` (older recipes by their link) |

## 9. Decisions made on your behalf (please confirm)
1. **Time budget is for meal**, the total time it takes to have dinner ready.
2. **Copy last week resets cooks** to the current default schedule instead of copying them.
3. **Spoonacular API key lives in an env var**, not in the settings UI, so the secret never touches the DB or the browser.
4. **Cook-schedule changes propagate** to future dishes whose cook wasn't set manually, using the same semantics as recurrence.
5. **Kids cannot check off grocery items** (they are strictly view-only).
6. **Library matches appear first** in the suggest flow, to save quota.
7. **Cooking instructions are not stored**. The app links to the source.

**Added during Milestone 1 (implementation decisions):**

8. **Removed members can be restored.** Archiving can be undone from Settings → Members.
9. **Changing a member's role requires a new credential**, since adults use a password and kids a PIN. Demoting an adult releases their cook duties, just like archiving does.
10. **Resetting a password or PIN signs that member out everywhere**, except when you reset your own.
11. **Attempts during a lockout are neither checked nor counted.** A 4-digit PIN therefore allows at most about 480 guesses a day. This is acceptable for a tailnet-only app.
12. **Sessions are opaque random tokens.** Only their HMAC (keyed with `SESSION_SECRET`) is stored. The rolling 90-day expiry lives in the database, and the cookie itself is long-lived.

**Added during Milestone 2:**

13. **One cook per night.** The cook moved from `Dish` to `Dinner` (`cookUserId`, `cookManuallySet`). A database check allows a cook only on `planned` nights.
14. **"Save to library" off.** A dish with only a name is stored as free text. A dish with ingredients, a link, a ready time or notes gets a recipe that is archived immediately, so it stays out of the library and pickers but still feeds the grocery list.
15. **Marking a night Eat out / Leftovers removes its dishes** after a confirmation dialog that says how many will be removed. "Plan a dinner instead" returns the night to unplanned.
16. **Past-week unlocks are tied to the login session** (`week_unlocks` table, deleted with the session) and are logged to `audit_log` once per session and week. Signing out re-locks the week.
17. **Manual ingredients are stored as raw lines for now.** Spoonacular parsing arrives with the suggest flow and grocery list (Milestones 3 and 5).
18. **The "this week / next week" banner is shown to adults only**, since kids can't act on it.

**Added during Milestone 3:**

19. **Spoonacular recipes are saved as the household's own copy.** The terms allow keeping only id, title and image. The rest is prefilled in a Review step that an adult confirms or edits. Ingredient lines are stored raw and get parsed with the grocery list (Milestone 5).
20. **Library matches appear for sides too**, not just mains, and they remain when the quota is exhausted. A recipe matches when its title or any ingredient line contains the ingredient and its ready time fits the budget (recipes with no ready time count as fitting). Up to 5 are shown: those mentioning more of the extra ingredients first, then favorites. Each lists the extras it doesn't mention.
21. **The text-match step uses the doubled time budget.** Each result's badge reflects the recipe itself: any recipe over the budget is labeled "N min (over your M min)", and any found by text match is labeled "Similar to ‘X’".
22. **Either row can be skipped, including the main**, for example to add a side to a night that already has a main. At least one dish must be picked, and at most one main and one side (decision 52).
23. **Picking a Spoonacular recipe already in the library reuses that recipe** and skips the Review fields. If it was archived, it's restored with the newly confirmed copy.
24. **Quota is tracked per UTC date**, because Spoonacular resets at midnight UTC. Cached pages are still served when the quota is exhausted. Searching is adults-only, since it spends quota. Expired cache rows are deleted, not just ignored. *(Search moved to Tavily in decision 54; its credits are counted per UTC month. Searching is still adults-only.)*
25. **Fixtures are a hand-written sample corpus.** No API key was available to record real responses. A fixture transport filters the corpus the way `complexSearch` would. The ingredients `quota-exhausted` and `spoonacular-down` simulate a 402 and a timeout. Production must set `SPOONACULAR_LIVE=1`.

**Added during Milestone 4:**

26. **Recurring instances are created lazily.** Whenever the home, week or day view reads a range of nights, any night from today on that has no dinner row yet gets the matching rule's dishes and the default cook. Past nights are never filled. A night that was cleared by hand keeps its (now unplanned) row, so it isn't refilled.
27. **Rule changes recreate future, non-overridden instances.** Editing a rule (dishes, weekday or dates) or stopping it deletes those instances. The next read fills them again from whichever active rule covers them. Rules are never deleted, only stopped and restarted. Two active rules can't cover the same weekday on overlapping dates.
28. **"Repeat every <weekday>" in the day editor** creates a rule from that night's dishes, starting that night, and links the night as the first instance. If the night's cook or servings were set by hand, it starts out overridden, so a later rule edit won't undo them. Rules are also managed in Settings → Recurring meals.
29. **Rule dishes are typed by name in Settings.** A name that exactly matches a library recipe's title (case-insensitive, with autocomplete) links that recipe. Otherwise the name is stored as free text. A recipe already in the rule stays linked even if it was archived since.
30. **Copy last week fills "empty" nights from today on**, meaning unplanned nights with or without a dinner row. Unplanned source nights are skipped. Copied nights aren't linked to any rule. Recurring meals are filled first, so they count as already planned. The toast also mentions nights skipped because they're already past.
31. **"Last made" and "times made" count planned dinners before today.** Tonight counts once it's over.
32. **Archived recipes can be restored** from the library's "Archived" filter. Hidden recipes from decision 14 also appear there. Favoriting, archiving and restoring are adults-only. Kids can browse the library and recipe pages.

**Added during Milestone 5:**

33. **Ingredients are parsed right after saving**, outside the save itself, so a slow API never holds up the plan. If the quota is used up or Spoonacular is down, the lines stay pending and show as written under "Other". An hourly background job retries them, and the quota resets at midnight UTC. The same job parses lines saved before Milestone 5. Lines Spoonacular can't read stay raw for good.
34. **One checkbox per item.** Checking an item stores a check-off for each of its unit buckets (`itemKey` = ingredient + bucket), with the amount the server computes at that moment. If a bucket grows, or a new unit appears for that item, it resurfaces with a note such as "+1 onion needed since you checked this". Unchecking an item deletes its check-offs, so dismissing an entry under "No longer needed" forgets it.
35. **Display units are imperial unless every amount in a bucket was metric.** Amounts are rounded to quarters (½, ¼, ⅓). Size words ("2 large eggs") and "whole" count as plain counts. Every other unit ("can", "clove", "head") is its own bucket. A plain count shown next to other units reads "2 whole".
36. **Unparsed lines are grouped by the whole line**, lower-cased, so only identical lines merge.
37. **The grocery list follows the past-week lock.** A past week's list is read-only unless the week is unlocked.
38. **Changing the week start day re-keys this week and later weeks.** This week's check-offs and extra items move to the new current week. Each later week moves to the new week that holds most of its days. When two weeks land on the same new week, the latest check-off of an item wins. Past weeks are left alone. The settings warning appears as soon as the day is changed, before saving.
39. **Kids see the "Grocery list" link** on the week view, since they can read the list (§4.8). Copy last week stays adults-only.
40. **The fixture parser is rule-based.** It reads a leading amount and a unit word, then matches the longest known ingredient name, using the fixture corpus's ids and a small aisle table.

**Added during Milestone 6:**

41. **Each screen refetches only for events that touch it.** The week view, day editor and home screen follow their weeks' dinners. The grocery list follows its week's dinners and check-offs. Library screens follow recipes and dinners (for history), and Settings → Recurring meals follows rules. A refetch re-renders the screen on the server, and the device that made a change gets the event too. Typed-in form input survives a refetch, for example a dish being typed while another adult adds one. The exception is the night's cook and servings form, which shows the other adult's saved values (last write wins). The suggest flow doesn't refetch mid-search.
42. **Household-wide changes refresh every screen.** Saving settings or the cook schedule, and adding, editing, archiving or restoring a member, publishes `household.updated`, since a renamed member appears as the cook on many screens. Resetting a password or PIN publishes nothing, since nothing on screen changes.
43. **Kids get the event stream too**, since their screens should stay current. Events carry only dates and ids, never dish names. The stream re-checks the session with every 25-second heartbeat and closes once the member signs out, is removed or has their credentials reset.
44. **Reconnecting backs off from 1 s, doubling up to 30 s.** After any reconnect the screen refetches in full. A phone returning from the background always reconnects, because phones often drop the connection without the page noticing.
45. **The JSON export is adults-only** (`GET /api/export`, a download named `meal-plan-<date>.json`, format version 1). It includes archived members and recipes, since past dinners refer to them. It leaves out credential hashes, sessions, login attempts, the Spoonacular cache and quota, week unlocks and the audit log. It is a record of the data, not a restore format. Restoring uses the `pg_dump` backups.
46. **The PWA manifest is named "Meal Plan"**, not after the household. That way it needs no sign-in or database read, and the install prompt works from the login page. Icons are generated at build time, including an Apple touch icon for iOS, which ignores manifest icons. The service worker has no fetch handler, so nothing is cached.
47. **Backups can be taken on demand** with `docker compose run --rm backup now`, for example before an upgrade, besides the nightly 03:00 run.

**Added during Milestone 7:**

48. **The look is "Market"**, picked from three mockups: herb green (`#2f6b3a`) on a soft off-white, white rounded cards, and Bricolage Grotesque throughout. It has a matching dark theme and follows the system setting. The app icon and theme color match.
49. **Navigation is a floating bottom tab bar on phones** (Tonight, Week, Groceries, Library), which moves into the header from 768px up. Settings and Sign out are in an avatar menu in the header. Groceries opens the current week's list.
50. **Each cook has their own color**, used wherever their name appears on a night. The color comes from the order members joined (kids included), so it never changes when someone joins or leaves. Six colors cycle. A planned night without a cook shows "No cook" in the attention color.
51. **Home shows the week as a strip of seven day tiles** above tonight's card, each with a dot: filled when planned, an outline when eating out or having leftovers, and orange when a night from today on still needs a dish or a cook. Unplanned nights from today on show a "Plan" button for adults on Home and the week view. The week view shows how many of the 7 nights are settled (planned, eating out or leftovers).

**Added after Milestone 7:**

52. **The suggest flow picks at most one main and one side**, each searched with its own ingredient plus up to 3 ingredients to cook it with. This replaces up to 3 side rows, one per ingredient. Adding more dishes to a night is still possible with manual entry or "From library".
53. **Extra ingredients are required at first and dropped before anything else is relaxed**, so a result missing an extra still fits the time budget. A result found without the extras is badged with the ones it doesn't use ("Without lemon"), judged from its title and ingredient lines. Extras that repeat the main ingredient or each other are ignored. "Show 3 more" keeps the same extras.

**Added with web recipe search (issue 14):**

54. **Recipe search uses Tavily web search over a short list of recipe sites, replacing Spoonacular's `complexSearch`**, whose results were poor. Allrecipes has no API, and Brave and Google need a card or are closed to new users; Tavily's free plan (1,000 credits a month) doesn't. Spoonacular still parses ingredient lines.
55. **Results are filtered by the app from each page's schema.org Recipe data**, not by the search engine: ingredients by whole-word match in the ingredient lines (with plurals), time from the page's total or prep plus cook time, and dish type from its category.
56. **Recipes with no listed cook time are left out**, so the time budget always means what it says.
57. **Recipes with no category are kept**; only a category that clearly says otherwise (dessert, drink, the other role) drops a result.
58. **The "Similar to" step accepts any search result within twice the time**, since a web search has already matched the ingredient as text. It replaces Spoonacular's `query` text match.
59. **Pages are fetched only from the recipe-site allowlist, over https, at public addresses**, since search results come from the open web. Changing `RECIPE_SITES` changes both what's searched and what may be fetched.
60. **A search's result lists are pinned for an hour** so "Show 3 more" walks a stable list; after that the search starts again.
61. **The same recipe is recognized by its normalized URL (`sourceKey`)**, derived on the server from the picked page. Older Spoonacular recipes are matched by their link the first time they're picked again.
62. **The default recipe sites were picked from live checks** (Dec 2026): each is covered by Tavily and serves recipe data with times. Serious Eats, Simply Recipes and Allrecipes returned no Tavily results at all, and including them cut the results for the others; Bon Appétit's pages list no cook time; Cookie and Kate, Damn Delicious, Food52 and The Kitchn refuse page fetches. A page's identity is its same-site canonical link when it declares one, and a result with the same site and title as one already shown is skipped, so tracking-parameter and comment-page copies don't repeat. Mains search for "dinner recipe" rather than "main dish recipe", which mostly found sites' main-dish category pages.

## 10. Risks and open questions
- **Recipe sites' terms:** the app fetches single recipe pages a household member asked for and saves an adult-confirmed copy of the ingredients, never the instructions. Each site's terms on automated fetching weren't reviewed one by one. Sites that block the fetch simply drop out of results; remove any site that objects from `RECIPE_SITES`.
- **Tavily credits (1,000/month free):** a suggest flow costs one or two credits per dish, and repeats within an hour are free. Watch the Settings meter for the first few weeks.
- **Spoonacular parsing quota (~150 points/day):** parsing a saved recipe's ingredients costs a point or two. Heavy planning days could defer parsing to the next day.
- **iOS PWA quirks:** no notifications are planned, so the main risks are session cookie persistence and Tailscale VPN reconnect latency when the app is opened.
- **Unit conversion quality:** Spoonacular ingredient IDs make grouping reliable, but amounts like "1 can" or "1 bunch" won't merge. This is acceptable by design.

## 11. Milestones
1. **Foundation:** Docker Compose, DB schema, auth (password and PIN), roles, settings, members.
2. **Planning core:** week view, day editor, manual dishes, cook schedule, eat out/leftovers, home screen, past-week lock.
3. **Suggest flow:** Spoonacular proxy, cache, quota tracking, mains and sides, relaxation, library save.
4. **Library and reuse:** favorites, history and last-made, archive, copy last week, recurring rules.
5. **Grocery list:** parsing, scaling, aggregation, aisles, check-offs with snapshots, manual items.
6. **Real-time and polish:** SSE sync, PWA manifest, JSON export, backup container, Playwright end-to-end tests.
7. **Gloss and UI/UX:** make the PWA look pleasing. Create a couple of mockups to decide from, then implement the chosen one.

## 12. Acceptance criteria (v1)
- An adult can plan a full week (mix of suggested, manual, recurring and eat-out nights) on a phone in under 5 minutes, with cooks auto-filled.
- A kid logged in with a PIN sees tonight's dinner and cook, and cannot change anything.
- With two phones on the grocery list, a check on one appears on the other within 2 s.
- Swapping a dinner after shopping correctly resurfaces newly needed items and moves bought, no-longer-needed items to their own section.
- When the quota is exhausted, the suggest flow degrades to library matches without errors.
- A JSON export contains household settings, users (no hashes), recipes, dinners, dishes, rules and grocery state.
