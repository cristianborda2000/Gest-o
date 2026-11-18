-- Use the current registration details for receipts from the same CNPJ.
-- The stored historical snapshots and payment records remain intact.
begin;

create or replace function zama_private.project_receipt_issuer()
returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_object(
    'brand','ZAMA GROUP',
    'legal_name','ZAMA GROUP SOLUCOES TECNOLOGICAS LTDA',
    'cnpj','67.737.649/0001-60',
    'address','Rua Doutor Pedro Arbues, 68, andar 2 - Luz, São Paulo/SP',
    'postal_code','01105-030'
  );
$$;
revoke all on function zama_private.project_receipt_issuer()
  from public,anon,authenticated,service_role;

create or replace function public.zama_project_receipt_get(p_owner uuid,p_receipt_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  result jsonb;
  current_issuer constant jsonb := zama_private.project_receipt_issuer();
begin
  if p_owner is null or auth.uid() is distinct from p_owner or not zama_private.project_access(p_owner,'',true) then
    raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501';
  end if;
  select snapshot into result from zama_private.project_receipts where owner_id=p_owner and id=p_receipt_id;
  if not found then
    raise exception 'PROJECT_RECEIPT_NOT_FOUND' using errcode='22023';
  end if;
  -- Apply the corrected registration in the PDF response for this CNPJ only.
  if translate(result#>>'{issuer,cnpj}', './- ', '') = translate(current_issuer->>'cnpj', './- ', '') then
    return jsonb_set(result, '{issuer}', current_issuer);
  end if;
  return result;
end $$;

create or replace function public.zama_project_payment_record(p_owner uuid,p_id uuid,p_installment text,p_paid_on date,
 p_request_id uuid,p_revision integer,p_amount_cents bigint,p_method text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p public.zama_projects; c zama_private.project_commercial; r zama_private.project_receipts;
 v_fingerprint text; v_receipt jsonb; v_id uuid; v_amount bigint; v_remaining bigint;
begin
 if p_owner is null or auth.uid() is distinct from p_owner or not zama_private.project_access(p_owner,'',true) then
   raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
 if p_request_id is null or p_installment is null or p_installment not in ('entry','balance') or p_paid_on is null
   or p_paid_on>(clock_timestamp() at time zone 'America/Sao_Paulo')::date or p_amount_cents is null
   or length(coalesce(p_method,''))>100 then raise exception 'PROJECT_INVALID_PAYMENT' using errcode='22023'; end if;
 -- Serialize same-owner request IDs across different projects as well.
 perform pg_advisory_xact_lock(hashtextextended(p_owner::text||':'||p_request_id::text,0));
 v_fingerprint:=jsonb_build_array(p_id,p_installment,p_paid_on,p_amount_cents,p_method)::text;
 select * into r from zama_private.project_receipts where owner_id=p_owner and request_id=p_request_id;
 if found then
   if r.fingerprint<>v_fingerprint then raise exception 'PROJECT_REQUEST_CONFLICT' using errcode='22023'; end if;
   select * into p from public.zama_projects where id=p_id and owner_id=p_owner;
   return jsonb_build_object('project',zama_private.project_json(p),'commercial',public.zama_project_commercial_get(p_owner,p_id),'receipt',r.snapshot);
 end if;
 select * into p from public.zama_projects where id=p_id and owner_id=p_owner for update;
 if not found then raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
 if p_revision is distinct from p.revision then raise exception 'PROJECT_CONFLICT' using errcode='40001'; end if;
 select * into c from zama_private.project_commercial where project_id=p_id and owner_id=p_owner;
 if not found then raise exception 'PROJECT_TERMS_REQUIRED' using errcode='22023'; end if;
 if exists(select 1 from zama_private.project_receipts where project_id=p_id and installment=p_installment) then
   raise exception 'PROJECT_PAYMENT_ALREADY_RECORDED' using errcode='22023'; end if;
 if p_installment='balance' and not exists(select 1 from zama_private.project_receipts where project_id=p_id and installment='entry') then
   raise exception 'PROJECT_ENTRY_REQUIRED' using errcode='22023'; end if;
 v_amount:=case when p_installment='entry' then c.total_cents/2 else c.total_cents-c.total_cents/2 end;
 if p_amount_cents<>v_amount then raise exception 'PROJECT_PAYMENT_AMOUNT_MISMATCH' using errcode='22023'; end if;
 select c.total_cents-v_amount-coalesce(sum((snapshot->>'amount_cents')::bigint),0) into v_remaining
   from zama_private.project_receipts where project_id=p_id;
 v_id:=gen_random_uuid();
 v_receipt:=jsonb_build_object('id',v_id,'number','ZAMA-'||to_char(p_paid_on,'YYYY')||'-'||upper(replace(v_id::text,'-','')),
   'project_id',p_id,'installment',p_installment,'amount_cents',v_amount,'total_cents',c.total_cents,
   'remaining_cents',v_remaining,'paid_on',p_paid_on,'method',coalesce(nullif(btrim(p_method),''),'Não informado'),
   'issued_at',clock_timestamp(),'balance_due_date',c.balance_due_date,'service','Implementação ZAMA',
   'issuer',zama_private.project_receipt_issuer(),
   'customer',jsonb_build_object('company_name',coalesce(nullif(p.company_name,''),p.client_name),'email',p.client_email,'phone',p.client_phone));
 insert into zama_private.project_receipts(id,project_id,owner_id,installment,request_id,fingerprint,snapshot)
   values(v_id,p_id,p_owner,p_installment,p_request_id,v_fingerprint,v_receipt);
 update public.zama_projects set revision=revision+1,updated_at=clock_timestamp() where id=p_id returning * into p;
 perform zama_private.project_sync_finance(p_owner,p_id);
 return jsonb_build_object('project',zama_private.project_json(p),'commercial',public.zama_project_commercial_get(p_owner,p_id),'receipt',v_receipt);
end $$;

notify pgrst,'reload schema';
commit;
