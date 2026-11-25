---
name: route-planning
description: "Plan trips between places: directions, travel times across modes, comparing many origins and destinations, elevation for walks and rides, and arrival times across timezones. Use for commutes, meetups, errands and travel logistics."
tools: [maps_directions, maps_distance_matrix, maps_elevation, convert_time]
requires: [places-lookup]
---

# Route planning

Resolve places with `places-lookup` first when names are vague ("the office", "a park near me").

## Which call

| Question | Call |
|---|---|
| How do I get from A to B? | `maps_directions` with `origin`, `destination`, `mode` |
| Which of these places is closest for everyone? | `maps_distance_matrix` with arrays of `origins` and `destinations` |
| Is this running route hilly? | `maps_elevation` with sampled `locations` along it |
| When do I land in local time? | `convert_time` with source and target IANA timezones |

## Steps for a fair meetup spot

1. List each person's starting point as an origin.
2. List three to six candidate venues as destinations.
3. `maps_distance_matrix` with `mode` set to what people will actually use (`transit` in dense cities).
4. Pick the venue that minimizes the worst travel time, not the average. Nobody enjoys being the one with the 70 minute trip.
5. Give per-person times.

## Steps for directions

1. `maps_directions`. Mention total duration, distance and the two or three key steps, not every turn.
2. For `transit`, note transfers. For `bicycling`, check elevation if the route seems hilly.

## Example

"Three of us, Brooklyn Heights, Astoria and the Lower East Side. Where should we get dinner?"
Distance matrix with three origins and four candidate neighborhoods by transit; recommend the one with the lowest maximum time.

## Pitfalls

- Durations are estimates without live traffic unless the provider says otherwise.
- `convert_time` needs IANA names (`America/New_York`, `Europe/Berlin`), not abbreviations like EST.
- Elevation for a route needs several sample points; two endpoints say nothing about the hill in the middle.
