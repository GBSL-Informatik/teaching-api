-- Keeps one permission per user and document root, and one per group and document root, before the
-- unique constraints on (document_root_id, user_id) and (document_root_id, student_group_id) are added:
-- the one with the highest access, as in the views (the enum orders None > RW > RO).

-- 1. List the duplicates
SELECT 'user' AS kind, document_root_id, user_id AS subject_id, count(*) AS permissions,
    array_agg(access ORDER BY access DESC) AS accesses
FROM root_user_permissions
GROUP BY document_root_id, user_id
HAVING count(*) > 1
UNION ALL
SELECT 'group', document_root_id, student_group_id, count(*),
    array_agg(access ORDER BY access DESC)
FROM root_group_permissions
GROUP BY document_root_id, student_group_id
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

WITH ranked AS (
    SELECT
        id,
        ROW_NUMBER() OVER (PARTITION BY document_root_id, student_group_id ORDER BY access DESC, id) AS rn
    FROM root_group_permissions
)
DELETE FROM root_group_permissions rgp
USING ranked
WHERE rgp.id = ranked.id
  AND ranked.rn > 1
RETURNING rgp.*;
