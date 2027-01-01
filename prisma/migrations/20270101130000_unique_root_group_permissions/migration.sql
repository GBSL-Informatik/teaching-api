-- CreateIndex
CREATE UNIQUE INDEX "root_group_permissions_document_root_id_student_group_id_key" ON "root_group_permissions"("document_root_id", "student_group_id");
