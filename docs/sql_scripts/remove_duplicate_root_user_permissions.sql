-- Keeps one permission per user and document root before the unique constraint on
-- (document_root_id, user_id) is added: the one with the highest access, as in the views
-- (the enum orders None_User > RW_User > RO_User).

-- 1. List the duplicates
SELECT document_root_id, user_id, count(*) AS permissions, array_agg(access ORDER BY access DESC) AS accesses
FROM root_user_permissions
GROUP BY document_root_id, user_id
HAVING count(*) > 1;

-- 2. Delete all but the permission with the highest access
WITH ranked AS (
    SELECT
        id,
        ROW_NUMBER() OVER (PARTITION BY document_root_id, user_id ORDER BY access DESC, id) AS rn
    FROM root_user_permissions
)
DELETE FROM root_user_permissions rup
USING ranked
WHERE rup.id = ranked.id
  AND ranked.rn > 1
RETURNING rup.*;
