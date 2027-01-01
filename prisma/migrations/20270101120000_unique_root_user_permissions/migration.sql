-- CreateIndex
CREATE UNIQUE INDEX "root_user_permissions_document_root_id_user_id_key" ON "root_user_permissions"("document_root_id", "user_id");
