import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateUploadSessions1797185264367 implements MigrationInterface {
  name = 'CreateUploadSessions1797185264367';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."upload_parts_status_enum" AS ENUM('pending', 'uploaded')`,
    );
    await queryRunner.query(
      `CREATE TABLE "upload_parts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "upload_session_id" uuid NOT NULL, "part_number" integer NOT NULL, "status" "public"."upload_parts_status_enum" NOT NULL DEFAULT 'pending', "etag" character varying(100), "size_bytes" bigint, "created_at" TIMESTAMP NOT NULL DEFAULT now(), "updated_at" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_c30e5bea8d9b5f4805eac5b104a" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_upload_parts_session_part_number" ON "upload_parts" ("upload_session_id", "part_number") `,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."upload_sessions_status_enum" AS ENUM('uploading', 'completed', 'aborted', 'expired')`,
    );
    await queryRunner.query(
      `CREATE TABLE "upload_sessions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "video_id" uuid NOT NULL, "upload_id" character varying(512) NOT NULL, "object_key" character varying(512) NOT NULL, "part_size" bigint NOT NULL, "status" "public"."upload_sessions_status_enum" NOT NULL DEFAULT 'uploading', "expires_at" TIMESTAMP NOT NULL, "created_at" TIMESTAMP NOT NULL DEFAULT now(), "updated_at" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "REL_a0c9961c327fca4a5cfea37c5f" UNIQUE ("video_id"), CONSTRAINT "PK_4b6ca30b8bb2baa0de9c6bf8fea" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_upload_sessions_status_expires_at" ON "upload_sessions" ("status", "expires_at") `,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_upload_sessions_video_id" ON "upload_sessions" ("video_id") `,
    );
    await queryRunner.query(
      `ALTER TABLE "upload_parts" ADD CONSTRAINT "FK_9a386252bd218fe8a5e09462ff1" FOREIGN KEY ("upload_session_id") REFERENCES "upload_sessions"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "upload_sessions" ADD CONSTRAINT "FK_a0c9961c327fca4a5cfea37c5fb" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "upload_sessions" DROP CONSTRAINT "FK_a0c9961c327fca4a5cfea37c5fb"`,
    );
    await queryRunner.query(
      `ALTER TABLE "upload_parts" DROP CONSTRAINT "FK_9a386252bd218fe8a5e09462ff1"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_upload_sessions_video_id"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_upload_sessions_status_expires_at"`,
    );
    await queryRunner.query(`DROP TABLE "upload_sessions"`);
    await queryRunner.query(`DROP TYPE "public"."upload_sessions_status_enum"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_upload_parts_session_part_number"`,
    );
    await queryRunner.query(`DROP TABLE "upload_parts"`);
    await queryRunner.query(`DROP TYPE "public"."upload_parts_status_enum"`);
  }
}
