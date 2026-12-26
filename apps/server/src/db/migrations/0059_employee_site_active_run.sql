CREATE UNIQUE INDEX "agent_runs_site_active_reasoning_uq" ON "agent_runs" USING btree ("site_id") WHERE
    "agent_runs"."site_id" IS NOT NULL
    AND "agent_runs"."workflow_type" = 'employee_thread_reasoning'
    AND "agent_runs"."status" IN ('claimed', 'running')
  ;
