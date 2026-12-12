# SELLAL Kasir PRO — Security Specification & Dirty Dozen TDD

## 1. Data Invariants
1. **Store Access Gate**: Only verified Google accounts belonging to the bootstrapped store owner (`ejafebriansyah3@gmail.com`) or an active entry in `/store_members/{uid}` can read or write store resources.
2. **Admin-Only Catalog & Store Configuration**: Only an `Admin` can create, edit, deactivate, or delete `/products`, `/store_settings`, `/pos_users`, `/store_members`, or `/media_assets`.
3. **Non-Negative Stock & Atomic Checkout**: Product stock (`stok`) can never be `< 0`. When a Kasir updates `/products/{id}` during checkout, only `stok`, `updatedAt`, and `lastTxId` may change, `stok` must strictly decrease (`stok < existing().stok`), and `/transactions/{lastTxId}` must exist after the atomic batch/commit (`existsAfter`).
4. **Immutable Audit Records**: `/transactions/{txId}` and `/stock_logs/{logId}` are strictly append-only; neither Admin nor Kasir can mutate or delete historical transactions or stock logs.
5. **Strict Payload Boundaries & Temporal Integrity**: Every document ID matches `^[a-zA-Z0-9_\-]+$` (`<= 128` chars), every string enforces `.size()` bounds, `createdAt == request.time` on creation, `createdAt` is immutable on update, and `updatedAt == request.time` on update.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Read/Write**: Unauthenticated user (`auth == null`) attempting to read `/products` or `/transactions`.
2. **Unverified Email Spoofing**: Authenticated user with `email: "ejafebriansyah3@gmail.com"` and `email_verified: false` attempting admin write to `/store_settings/main`.
3. **Unauthorized External User**: Verified user (`other@gmail.com`) not in `/store_members` attempting to read `/pos_users` or `/products`.
4. **Shadow Ghost Field Injection**: Admin creating a product with an extra unknown field `isDiscountBypassed: true` (blocked by `keys().hasOnly(...)`).
5. **Kasir Price Tampering**: Kasir attempting to update `harga` on `/products/prod_1` (blocked because Kasir action only allows `['stok', 'updatedAt', 'lastTxId']`).
6. **Negative Stock Manipulation**: Kasir attempting to set `stok: -5` on `/products/prod_1` during checkout.
7. **Orphaned Stock Deduction (Sync Bypass)**: Kasir decrementing `stok` on `/products/prod_1` with `lastTxId: "tx_fake"` without creating `/transactions/tx_fake` in the same atomic commit (`existsAfter` fails).
8. **Transaction Spoofing (UID Mismatch)**: Kasir creating `/transactions/tx_123` with `kasirUid: "another_uid"` instead of `request.auth.uid`.
9. **Transaction Tampering / Deletion**: User attempting to `update` `total: 1000` or `delete` `/transactions/tx_123`.
10. **Stock Log Deletion**: User attempting to `delete` `/stock_logs/log_1`.
11. **ID Poisoning**: User attempting to write `/products/` with a 300-character ID or invalid characters (`../admin`).
12. **Client Timestamp Forgery**: Creating a product or transaction with a backdated `createdAt` instead of `request.time`.
