---
name: places-lookup
description: Find businesses and places, turn addresses into coordinates and back, and pull details like hours, ratings and phone numbers. Use when the user asks for nearby options, a venue's details, or where an address is.
tools: [brave_local_search, maps_search_places, maps_place_details, maps_geocode, maps_reverse_geocode]
---

# Places lookup

Two providers are available. Use the one that fits, not both by default.

- `maps_search_places` plus `maps_place_details`: structured results with place IDs, opening hours and ratings. Best when you will chain into routing.
- `brave_local_search`: quick list of local businesses with addresses and phone numbers. Good for "a few options near X".

## Steps

1. **Anchor the location.** If the user gave an address or neighborhood, `maps_geocode` it to get latitude and longitude. If they gave coordinates (from a photo, a device), `maps_reverse_geocode` to get a human address.
2. **Search.** `maps_search_places` with `query` ("vegan ramen"), `location` as `{latitude, longitude}` and a `radius` in meters (800 for walking, 5000 for a short drive).
3. **Shortlist** three to five results by rating, distance and whether they are open at the time the user cares about.
4. **Details** for the shortlist only: `maps_place_details` with each `place_id`. Pull hours, phone, website, price level.
5. **Answer** with name, one-line reason, distance, hours on the relevant day, and a link if available.

## Example

"Find a quiet cafe with wifi near Union Square for a 2pm call."

1. `maps_geocode` "Union Square, New York".
2. `maps_search_places` query "cafe wifi", radius 800.
3. `maps_place_details` on the top four; drop any closed at 2pm.
4. Recommend two, noting reviews that mention noise.

## Pitfalls

- Hours change around holidays. Say "listed hours" rather than promising.
- Ratings from few reviews are noise. Mention the count.
- Do not geocode a private person's home address the user did not provide.
