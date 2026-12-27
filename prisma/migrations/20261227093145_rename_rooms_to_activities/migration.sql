-- Rename rooms to activities (#80): "room" is the socket.io term already. Renames keep the data.
ALTER TABLE "rooms" RENAME TO "activities";

ALTER TABLE "activities" RENAME CONSTRAINT "rooms_pkey" TO "activities_pkey";

ALTER TABLE "activities" RENAME CONSTRAINT "rooms_id_fkey" TO "activities_id_fkey";

ALTER TABLE "activities" RENAME CONSTRAINT "rooms_owner_id_fkey" TO "activities_owner_id_fkey";

ALTER INDEX "rooms_list_id_idx" RENAME TO "activities_list_id_idx";
