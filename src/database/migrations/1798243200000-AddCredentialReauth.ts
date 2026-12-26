import { MigrationInterface, QueryRunner } from "typeorm";

export class AddCredentialReauth1798243200000 implements MigrationInterface {
    name = 'AddCredentialReauth1798243200000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "credentials" ADD "reauthRequiredAt" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "credentials" ADD "lastRefreshError" text`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "credentials" DROP COLUMN "lastRefreshError"`);
        await queryRunner.query(`ALTER TABLE "credentials" DROP COLUMN "reauthRequiredAt"`);
    }

}
