// Generated from packages/policy-guard/src/cedar/policies.ts; a test keeps them identical.

@id("doa-staff")
permit (principal, action == SpendWrit::Action::"proceed", resource)
when {
  resource.stage != "autonomous" &&
  resource.amount_minor <= resource.org.staff_max_minor
};

@id("doa-manager")
permit (principal, action == SpendWrit::Action::"proceed", resource)
when {
  resource.stage != "autonomous" &&
  resource.amount_minor > resource.org.staff_max_minor &&
  resource.amount_minor <= resource.org.manager_max_minor
};

@id("doa-owner")
permit (principal, action == SpendWrit::Action::"proceed", resource)
when {
  resource.stage != "autonomous" &&
  resource.amount_minor > resource.org.manager_max_minor
};

@id("open-mandate-path")
permit (principal, action == SpendWrit::Action::"proceed", resource)
when { resource.stage == "autonomous" };

@id("kill-switch")
forbid (principal, action, resource)
when { context.kill_switch_active };

@id("sod-self-approval")
forbid (principal, action == SpendWrit::Action::"proceed", resource)
when {
  context has approver_id &&
  context.approver_id == context.requester_id
}
unless {
  context.solo_mode &&
  context has approver_role &&
  ["owner", "solo_owner"].contains(context.approver_role)
};

@id("sod-receiver-conflict")
forbid (principal, action == SpendWrit::Action::"proceed", resource)
when {
  context has receiver_id &&
  (context.receiver_id == context.requester_id ||
   (context has approver_id && context.receiver_id == context.approver_id))
}
unless {
  context.solo_mode &&
  context has receiver_role &&
  ["owner", "solo_owner"].contains(context.receiver_role)
};

@id("vendor-unverified")
forbid (principal, action == SpendWrit::Action::"proceed", resource)
when {
  context.payee_required &&
  !(context has payee && context.payee.verified_vendor)
};

@id("vendor-agentfacts-invalid")
forbid (principal, action == SpendWrit::Action::"proceed", resource)
when { context has payee && !context.payee.agentfacts_valid };

@id("ofac-match")
forbid (principal, action == SpendWrit::Action::"proceed", resource)
when { context has payee && context.payee.ofac == "match" };
