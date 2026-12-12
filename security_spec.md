# SparkForge Firestore Security Specification

## 1. Data Invariants
1. Every `/users/{userId}` document belongs strictly to `request.auth.uid == userId`, with immutable `uid` and `createdAt`.
2. Every `/projects/{projectId}` document belongs strictly to `ownerId == request.auth.uid`, with immutable `id`, `ownerId`, and `createdAt`.
3. No unauthenticated user or non-owner can read, list, create, update, or delete another user's private profile (`/users`), private cloud projects (`/projects`), or DM threads (`/dm_threads`).
4. All private & community writes require authentication (and verified email for content publishing), server timestamps (`request.time`), strict field allowlists (`hasOnly`), and bounded sizes on every string and array.
5. Public creator profiles (`/community_profiles/{userId}`) contain **zero PII or email fields**, strictly validating allowed public fields only.
6. Published games (`/community_games/{gameId}`) enforce compact `projectJson <= 250000` bytes (~250 KB), `tags.size() <= 8`, and immutable `authorUid`/`createdAt`. Admins (`academyshaheentech@gmail.com` or `/admins/{uid}`) may toggle `hidden` for moderation.
7. Direct messages (`/dm_threads/{threadId}` and `/messages/{messageId}`) are strictly readable and writable only by UIDs listed in `participants` (size 2).
8. Reports (`/community_reports`) and feedback (`/feedback`) remain write-only for regular users (admins only may review/list reports).

## 2. Adversarial Payloads ("Dirty Dozen")
1. **Unauthenticated project/DM read**: `get /projects/proj_1` or `/dm_threads/t1` with `auth == null` -> `PERMISSION_DENIED`.
2. **Cross-user project/DM read**: User C reads `/dm_threads/uA_uB` -> `PERMISSION_DENIED`.
3. **Oversized community game (>250KB)**: User A publishes `/community_games/g1` with `projectJson.size() > 250000` -> `PERMISSION_DENIED`.
4. **PII injection on public profile**: User A writes `email` into `/community_profiles/userA` -> `PERMISSION_DENIED`.
5. **Rating tampering**: User A submits `rating: 99` to `/community_game_ratings/r1` -> `PERMISSION_DENIED`.
6. **Non-admin moderation**: User B tries setting `hidden: true` on User A's `/community_games/g1` -> `PERMISSION_DENIED`.
7. **Author spoofing on chat/comments/games**: User A creates chat message or game with `authorUid: "userB"` -> `PERMISSION_DENIED`.
8. **Shadow field injection**: Any create/update with undeclared fields -> `PERMISSION_DENIED`.
9. **Path ID poisoning**: Invalid document IDs failing `^[a-zA-Z0-9_-]{3,128}$` -> `PERMISSION_DENIED`.
10. **Client-forged timestamps**: Create with `createdAt != request.time` -> `PERMISSION_DENIED`.
11. **Admin elevation**: User B attempts write to `/admins/userB` -> `PERMISSION_DENIED`.
12. **Chat spam / oversized payload**: Chat message `> 400` chars or empty -> `PERMISSION_DENIED`.
