ALTER TYPE "rentnerproxy"."audit_action" ADD VALUE 'abort';--> statement-breakpoint
ALTER TYPE "rentnerproxy"."audit_resource" ADD VALUE 'app-legacy-handoff';--> statement-breakpoint
CREATE TABLE "rentnerproxy"."legacy_feature_handoff_refusals" (
	"installation_id" varchar(64) NOT NULL,
	"domain" varchar(32) NOT NULL,
	"reason" varchar(20) NOT NULL,
	"detail" varchar(500),
	"refused_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legacy_feature_handoff_refusals_installation_id_domain_pk" PRIMARY KEY("installation_id","domain"),
	CONSTRAINT "legacy_feature_handoff_refusals_domain_check" CHECK ("rentnerproxy"."legacy_feature_handoff_refusals"."domain" in ('monitoring', 'docker-discovery', 'load-balancer', 'dns', 'oidc', 'crowdsec')),
	CONSTRAINT "legacy_feature_handoff_refusals_reason_check" CHECK ("rentnerproxy"."legacy_feature_handoff_refusals"."reason" in ('invalidExport', 'unsupportedFormat', 'importFailed', 'other'))
);
--> statement-breakpoint
ALTER TABLE "rentnerproxy"."legacy_feature_handoff_requests" DROP CONSTRAINT "legacy_feature_handoff_requests_operation_check";--> statement-breakpoint
ALTER TABLE "rentnerproxy"."app_runtime_generations" ADD COLUMN "app_protocol_version" varchar(24) DEFAULT '1.0.0' NOT NULL;--> statement-breakpoint
ALTER TABLE "rentnerproxy"."app_runtime_generations" ADD COLUMN "platform_api_version" varchar(24) DEFAULT '1.0.0' NOT NULL;--> statement-breakpoint
ALTER TABLE "rentnerproxy"."app_runtime_generations" ADD COLUMN "ui_bridge_version" varchar(24);--> statement-breakpoint
ALTER TABLE "rentnerproxy"."legacy_feature_handoff_refusals" ADD CONSTRAINT "legacy_feature_handoff_refusals_installation_id_app_runtime_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "rentnerproxy"."app_runtime_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rentnerproxy"."legacy_feature_handoff_requests" ADD CONSTRAINT "legacy_feature_handoff_requests_operation_check" CHECK ("rentnerproxy"."legacy_feature_handoff_requests"."operation" in ('begin', 'commit', 'abort'));