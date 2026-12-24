-- view: view__document_user_permissions

-- rows with access None of others' documents are dropped only after the ranking: they outrank the shared access, see #79
SELECT
    ranked.document_root_id,
    ranked.user_id,
    ranked.access,
    ranked.document_id,
    ranked.root_user_permission_id,
    ranked.root_group_permission_id,
    ranked.group_id
FROM view__all_document_user_permissions ranked
    LEFT JOIN documents ON ranked.document_id = documents.id
WHERE ranked.access_rank = 1
    AND (
        ranked.access NOT IN ('None_DocumentRoot', 'None_StudentGroup', 'None_User')
        OR documents.author_id IS NULL
        OR documents.author_id = ranked.user_id
    )
