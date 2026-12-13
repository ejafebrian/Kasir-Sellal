-- Kasir Pro / POS System — Supabase PostgreSQL Schema, RLS Policies & Atomic RPCs
-- Jalankan script ini satu kali di Supabase Dashboard -> SQL Editor

create extension if not exists pgcrypto;

-- 1. PROFILES (1:1 dengan auth.users)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique,
  display_name text not null,
  role text not null default 'Kasir' check (role in ('Admin', 'Kasir')),
  active boolean not null default true,
  auth_email text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_profiles_username on public.profiles (username);
create index if not exists idx_profiles_role_active on public.profiles (role, active);

-- Tabel migrasi kredensial legacy (RLS aktif tanpa policy + REVOKE untuk anon/authenticated -> hanya service_role)
create table if not exists public.pos_legacy_credentials (
  profile_id uuid primary key references public.profiles(id) on delete cascade,
  scrypt_hash text not null,
  migrated_at timestamptz not null default now()
);

alter table public.pos_legacy_credentials enable row level security;
revoke all on table public.pos_legacy_credentials from public, anon, authenticated;

-- Tabel secret internal toko (webhook DANA hash tidak pernah diekspos ke anon/authenticated)
create table if not exists public.pos_store_secrets (
  id smallint primary key default 1 check (id = 1),
  dana_webhook_secret_hash text not null default '',
  updated_at timestamptz not null default now()
);

alter table public.pos_store_secrets enable row level security;
revoke all on table public.pos_store_secrets from public, anon, authenticated;

-- 2. CATEGORIES
create table if not exists public.categories (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  created_at timestamptz not null default now()
);

-- 3. MEDIA ASSETS
create table if not exists public.media_assets (
  asset_id text primary key,
  kind text not null check (kind in ('logo', 'product')),
  mime_type text not null check (mime_type in ('image/png', 'image/jpeg', 'image/webp')),
  data_url text not null,
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 262144),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

-- 4. STORE SETTINGS
create table if not exists public.store_settings (
  id smallint primary key default 1 check (id = 1),
  store_name text not null default 'SELLAL',
  slogan text not null default 'Fried Chicken & Ayam Geprek',
  owner_name text not null default 'Owner SELLAL',
  address text not null default 'Balapulang, Jawa Tengah',
  phone text not null default '0812-0000-0000',
  social_media text not null default '@sellal.balapulang',
  logo_asset_id text not null default '',
  paper_width text not null default '58mm' check (paper_width in ('58mm', '80mm')),
  show_logo boolean not null default true,
  show_address boolean not null default true,
  show_phone boolean not null default true,
  receipt_footer text not null default 'Simpan struk ini sebagai bukti pembayaran yang sah',
  thank_you_message text not null default 'TERIMA KASIH TELAH BERBELANJA',
  additional_info text not null default 'Ditunggu kedatangannya kembali!',
  static_qris_code text not null default '',
  qris_sandbox_mode boolean not null default true,
  updated_by text not null default 'system',
  updated_at timestamptz not null default now()
);

-- 5. PRODUCTS
create table if not exists public.products (
  id text primary key,
  nama text not null,
  category_id uuid references public.categories(id) on delete set null,
  kategori text not null default 'Fried Chicken',
  deskripsi text not null default '',
  harga integer not null check (harga >= 0),
  stok integer not null default 0 check (stok >= 0),
  min_stok integer not null default 5 check (min_stok >= 0),
  image_asset_id text not null default '',
  aktif boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_products_kategori_nama on public.products (kategori, nama);
create index if not exists idx_products_aktif on public.products (aktif);

-- 6. TRANSACTIONS
create table if not exists public.transactions (
  id text primary key,
  tx_number text not null unique,
  client_tx_id text not null unique,
  cashier_id uuid references public.profiles(id) on delete set null,
  kasir text not null,
  pelanggan text not null default '-',
  subtotal integer not null check (subtotal >= 0),
  diskon integer not null default 0 check (diskon >= 0),
  total integer not null check (total >= 0),
  bayar integer not null check (bayar >= 0),
  kembalian integer not null default 0 check (kembalian >= 0),
  metode text not null check (metode in ('Tunai', 'QRIS', 'Transfer', 'Debit')),
  payment_proof jsonb,
  total_item integer not null check (total_item > 0),
  date_key date not null,
  created_at_iso timestamptz not null default now()
);

create index if not exists idx_transactions_date_key on public.transactions (date_key desc, created_at_iso desc);
create index if not exists idx_transactions_cashier_id on public.transactions (cashier_id, created_at_iso desc);
create index if not exists idx_transactions_kasir on public.transactions (kasir, created_at_iso desc);

-- 7. TRANSACTION ITEMS
create table if not exists public.transaction_items (
  id uuid primary key default gen_random_uuid(),
  transaction_id text not null references public.transactions(id) on delete cascade,
  product_id text references public.products(id) on delete set null,
  nama text not null,
  kategori text not null default '',
  harga integer not null check (harga >= 0),
  qty integer not null check (qty > 0),
  subtotal integer not null check (subtotal >= 0)
);

create index if not exists idx_tx_items_tx_id on public.transaction_items (transaction_id);
create index if not exists idx_tx_items_product_id on public.transaction_items (product_id);

-- 8. STOCK LOGS
create table if not exists public.stock_logs (
  id text primary key,
  product_id text references public.products(id) on delete set null,
  product_name text not null,
  type text not null check (type in ('initial', 'sale', 'restock', 'adjustment')),
  delta integer not null,
  stock_before integer not null check (stock_before >= 0),
  stock_after integer not null check (stock_after >= 0),
  note text not null default '',
  actor_id uuid references public.profiles(id) on delete set null,
  actor_username text not null,
  transaction_id text references public.transactions(id) on delete set null,
  created_at_iso timestamptz not null default now()
);

create index if not exists idx_stock_logs_created on public.stock_logs (created_at_iso desc);
create index if not exists idx_stock_logs_product on public.stock_logs (product_id, created_at_iso desc);

-- 9. QRIS INTENTS
create table if not exists public.qris_intents (
  id text primary key,
  client_tx_id text not null unique,
  cashier_id uuid references public.profiles(id) on delete set null,
  kasir text not null,
  pelanggan text not null default '-',
  items jsonb not null default '[]'::jsonb,
  subtotal integer not null check (subtotal >= 0),
  diskon integer not null default 0 check (diskon >= 0),
  amount integer not null check (amount > 0),
  dynamic_qris text not null,
  crc text not null default '',
  merchant_name text not null default '',
  merchant_city text not null default '',
  is_sandbox_template boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'paid', 'cancelled')),
  created_at_iso timestamptz not null default now(),
  updated_at_iso timestamptz not null default now(),
  paid_at_iso timestamptz,
  transaction_id text references public.transactions(id) on delete set null,
  tx_number text,
  dana_notification jsonb
);

create index if not exists idx_qris_intents_status_amount on public.qris_intents (status, amount, created_at_iso desc);
create index if not exists idx_qris_intents_cashier on public.qris_intents (cashier_id, status);

-- 10. DANA NOTIFICATIONS
create table if not exists public.dana_notifications (
  id text primary key,
  source text not null,
  package_name text not null default '',
  amount integer not null default 0 check (amount >= 0),
  sender text not null default '',
  summary_text text not null default '',
  status text not null check (status in ('matched', 'unmatched', 'ignored')),
  reason text not null default '',
  intent_id text references public.qris_intents(id) on delete set null,
  transaction_id text references public.transactions(id) on delete set null,
  tx_number text not null default '',
  received_at_iso timestamptz not null default now()
);

create index if not exists idx_dana_notifs_received on public.dana_notifications (received_at_iso desc);

-- ==========================================
-- HELPER FUNCTIONS FOR RLS (NON-RECURSIVE)
-- ==========================================
create or replace function public.is_active_pos_user()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and active = true
  );
$$;

create or replace function public.is_pos_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'Admin' and active = true
  );
$$;

-- ==========================================
-- ROW LEVEL SECURITY (RLS)
-- ==========================================
alter table public.profiles enable row level security;
alter table public.categories enable row level security;
alter table public.media_assets enable row level security;
alter table public.store_settings enable row level security;
alter table public.products enable row level security;
alter table public.transactions enable row level security;
alter table public.transaction_items enable row level security;
alter table public.stock_logs enable row level security;
alter table public.qris_intents enable row level security;
alter table public.dana_notifications enable row level security;

-- Drop & recreate policies idempotently
do $$
declare
  pol record;
begin
  for pol in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public'
      and tablename in (
        'profiles', 'categories', 'media_assets', 'store_settings',
        'products', 'transactions', 'transaction_items', 'stock_logs',
        'qris_intents', 'dana_notifications'
      )
  loop
    execute format('drop policy if exists %I on %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  end loop;
end $$;

-- profiles
create policy profiles_select on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_pos_admin());

create policy profiles_admin_all on public.profiles
  for all to authenticated
  using (public.is_pos_admin())
  with check (public.is_pos_admin());

-- categories
create policy categories_select on public.categories
  for select to authenticated
  using (public.is_active_pos_user());

create policy categories_admin_write on public.categories
  for all to authenticated
  using (public.is_pos_admin())
  with check (public.is_pos_admin());

-- media_assets
create policy media_select on public.media_assets
  for select to authenticated
  using (public.is_active_pos_user());

create policy media_admin_write on public.media_assets
  for all to authenticated
  using (public.is_pos_admin())
  with check (public.is_pos_admin());

-- store_settings
create policy settings_select on public.store_settings
  for select to authenticated
  using (public.is_active_pos_user());

create policy settings_admin_write on public.store_settings
  for all to authenticated
  using (public.is_pos_admin())
  with check (public.is_pos_admin());

-- products
create policy products_select on public.products
  for select to authenticated
  using (public.is_pos_admin() or (public.is_active_pos_user() and aktif = true));

create policy products_admin_write on public.products
  for all to authenticated
  using (public.is_pos_admin())
  with check (public.is_pos_admin());

-- transactions
create policy transactions_select on public.transactions
  for select to authenticated
  using (public.is_pos_admin() or (public.is_active_pos_user() and cashier_id = auth.uid()));

create policy transactions_insert on public.transactions
  for insert to authenticated
  with check (public.is_pos_admin() or (public.is_active_pos_user() and cashier_id = auth.uid()));

create policy transactions_admin_modify on public.transactions
  for update to authenticated
  using (public.is_pos_admin())
  with check (public.is_pos_admin());

create policy transactions_admin_delete on public.transactions
  for delete to authenticated
  using (public.is_pos_admin());

-- transaction_items
create policy tx_items_select on public.transaction_items
  for select to authenticated
  using (
    public.is_pos_admin() or exists (
      select 1 from public.transactions t
      where t.id = transaction_id and t.cashier_id = auth.uid()
    )
  );

create policy tx_items_insert on public.transaction_items
  for insert to authenticated
  with check (
    public.is_pos_admin() or exists (
      select 1 from public.transactions t
      where t.id = transaction_id and t.cashier_id = auth.uid()
    )
  );

-- stock_logs
create policy stock_logs_select on public.stock_logs
  for select to authenticated
  using (public.is_pos_admin());

create policy stock_logs_admin_write on public.stock_logs
  for all to authenticated
  using (public.is_pos_admin())
  with check (public.is_pos_admin());

-- qris_intents
create policy qris_intents_select on public.qris_intents
  for select to authenticated
  using (public.is_pos_admin() or (public.is_active_pos_user() and cashier_id = auth.uid()));

create policy qris_intents_insert on public.qris_intents
  for insert to authenticated
  with check (public.is_pos_admin() or (public.is_active_pos_user() and cashier_id = auth.uid()));

create policy qris_intents_update on public.qris_intents
  for update to authenticated
  using (public.is_pos_admin() or (public.is_active_pos_user() and cashier_id = auth.uid()))
  with check (public.is_pos_admin() or (public.is_active_pos_user() and cashier_id = auth.uid()));

-- dana_notifications
create policy dana_notifs_select on public.dana_notifications
  for select to authenticated
  using (public.is_active_pos_user());

create policy dana_notifs_admin_write on public.dana_notifications
  for all to authenticated
  using (public.is_pos_admin())
  with check (public.is_pos_admin());

-- ==========================================
-- ATOMIC RPCs (ACID TRANSACTIONS & ROW LOCKS)
-- ==========================================
create or replace function public.rpc_execute_checkout(
  p_client_tx_id text,
  p_cashier_id uuid,
  p_kasir text,
  p_pelanggan text,
  p_metode text,
  p_diskon integer,
  p_bayar integer,
  p_items jsonb,
  p_payment_proof jsonb default null,
  p_tx_number text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx_id text := 'tx_' || p_client_tx_id;
  v_existing public.transactions%rowtype;
  v_existing_items jsonb;
  v_item record;
  v_prod public.products%rowtype;
  v_qty integer;
  v_subtotal integer := 0;
  v_total_item integer := 0;
  v_diskon integer := greatest(0, coalesce(p_diskon, 0));
  v_total integer;
  v_bayar integer;
  v_kembalian integer;
  v_now timestamptz := now();
  v_date_key date := (now() at time zone 'Asia/Jakarta')::date;
  v_tx_num text;
  v_line_total integer;
  v_before integer;
  v_after integer;
  v_res_items jsonb := '[]'::jsonb;
  v_line jsonb;
begin
  if auth.uid() is not null then
    if not public.is_active_pos_user() then
      raise exception 'Akun tidak aktif atau tidak memiliki akses kasir.' using errcode = '42501';
    end if;
    if not public.is_pos_admin() and p_cashier_id is distinct from auth.uid() then
      raise exception 'Kasir hanya dapat mencatat transaksi atas akun sendiri.' using errcode = '42501';
    end if;
  end if;

  -- Idempotensi: jika transaksi sudah ada, kembalikan transaksi tersebut
  select * into v_existing from public.transactions where id = v_tx_id;
  if found then
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', ti.product_id,
      'nama', ti.nama,
      'kategori', ti.kategori,
      'harga', ti.harga,
      'qty', ti.qty,
      'subtotal', ti.subtotal
    )), '[]'::jsonb) into v_existing_items
    from public.transaction_items ti
    where ti.transaction_id = v_existing.id;

    return jsonb_build_object(
      'idempotent', true,
      'transaction', jsonb_build_object(
        'id', v_existing.id,
        'txNumber', v_existing.tx_number,
        'clientTxId', v_existing.client_tx_id,
        'kasir', v_existing.kasir,
        'pelanggan', v_existing.pelanggan,
        'subtotal', v_existing.subtotal,
        'diskon', v_existing.diskon,
        'total', v_existing.total,
        'bayar', v_existing.bayar,
        'kembalian', v_existing.kembalian,
        'metode', v_existing.metode,
        'paymentProof', v_existing.payment_proof,
        'items', v_existing_items,
        'totalItem', v_existing.total_item,
        'dateKey', to_char(v_existing.date_key, 'YYYY-MM-DD'),
        'createdAtIso', v_existing.created_at_iso
      )
    );
  end if;

  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Keranjang transaksi tidak boleh kosong.' using errcode = 'P0001';
  end if;

  -- Agregasi & validasi item dengan row-level FOR UPDATE lock
  for v_item in
    select key as pid, sum((value)::integer) as qty
    from (
      select elem->>'id' as key, (elem->>'qty')::integer as value
      from jsonb_array_elements(p_items) elem
    ) s
    group by key
    order by key
  loop
    v_qty := v_item.qty::integer;
    if v_qty is null or v_qty <= 0 or v_qty > 10000 then
      raise exception 'Kuantitas produk tidak valid.' using errcode = 'P0001';
    end if;

    select * into v_prod from public.products where id = v_item.pid for update;
    if not found then
      raise exception 'Produk % tidak ditemukan.', v_item.pid using errcode = 'P0002';
    end if;
    if not v_prod.aktif then
      raise exception 'Produk "%" sedang dinonaktifkan.', v_prod.nama using errcode = 'P0001';
    end if;
    if v_prod.stok < v_qty then
      raise exception 'Stok "%" tidak mencukupi (tersisa %, diminta %).', v_prod.nama, v_prod.stok, v_qty using errcode = 'P0001';
    end if;

    v_line_total := v_prod.harga * v_qty;
    v_subtotal := v_subtotal + v_line_total;
    v_total_item := v_total_item + v_qty;
  end loop;

  if v_diskon > v_subtotal then
    raise exception 'Diskon tidak boleh melebihi subtotal belanja.' using errcode = 'P0001';
  end if;

  v_total := v_subtotal - v_diskon;
  if p_metode = 'Tunai' then
    v_bayar := greatest(0, coalesce(p_bayar, 0));
  else
    v_bayar := case when coalesce(p_bayar, 0) > 0 then p_bayar else v_total end;
  end if;

  if v_bayar < v_total then
    raise exception 'Nominal uang dibayar kurang dari total tagihan.' using errcode = 'P0001';
  end if;
  v_kembalian := v_bayar - v_total;

  v_tx_num := coalesce(nullif(trim(p_tx_number), ''), 'TRX-' || to_char(v_date_key, 'YYYYMMDD') || '-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 4)));

  insert into public.transactions (
    id, tx_number, client_tx_id, cashier_id, kasir, pelanggan,
    subtotal, diskon, total, bayar, kembalian, metode,
    payment_proof, total_item, date_key, created_at_iso
  ) values (
    v_tx_id, v_tx_num, p_client_tx_id, p_cashier_id, p_kasir, coalesce(nullif(trim(p_pelanggan), ''), '-'),
    v_subtotal, v_diskon, v_total, v_bayar, v_kembalian, p_metode,
    p_payment_proof, v_total_item, v_date_key, v_now
  );

  for v_item in
    select key as pid, sum((value)::integer) as qty
    from (
      select elem->>'id' as key, (elem->>'qty')::integer as value
      from jsonb_array_elements(p_items) elem
    ) s
    group by key
    order by key
  loop
    select * into v_prod from public.products where id = v_item.pid;
    v_qty := v_item.qty::integer;
    v_before := v_prod.stok;
    v_after := v_before - v_qty;
    v_line_total := v_prod.harga * v_qty;

    update public.products
      set stok = v_after, updated_at = v_now
      where id = v_prod.id;

    insert into public.transaction_items (
      transaction_id, product_id, nama, kategori, harga, qty, subtotal
    ) values (
      v_tx_id, v_prod.id, v_prod.nama, v_prod.kategori, v_prod.harga, v_qty, v_line_total
    );

    insert into public.stock_logs (
      id, product_id, product_name, type, delta, stock_before, stock_after,
      note, actor_id, actor_username, transaction_id, created_at_iso
    ) values (
      'log_sale_' || p_client_tx_id || '_' || v_prod.id,
      v_prod.id, v_prod.nama, 'sale', -v_qty, v_before, v_after,
      'Penjualan ' || v_tx_num, p_cashier_id, p_kasir, v_tx_id, v_now
    );

    v_line := jsonb_build_object(
      'id', v_prod.id,
      'nama', v_prod.nama,
      'kategori', v_prod.kategori,
      'harga', v_prod.harga,
      'qty', v_qty,
      'subtotal', v_line_total
    );
    v_res_items := v_res_items || jsonb_build_array(v_line);
  end loop;

  return jsonb_build_object(
    'idempotent', false,
    'transaction', jsonb_build_object(
      'id', v_tx_id,
      'txNumber', v_tx_num,
      'clientTxId', p_client_tx_id,
      'kasir', p_kasir,
      'pelanggan', coalesce(nullif(trim(p_pelanggan), ''), '-'),
      'subtotal', v_subtotal,
      'diskon', v_diskon,
      'total', v_total,
      'bayar', v_bayar,
      'kembalian', v_kembalian,
      'metode', p_metode,
      'paymentProof', p_payment_proof,
      'items', v_res_items,
      'totalItem', v_total_item,
      'dateKey', to_char(v_date_key, 'YYYY-MM-DD'),
      'createdAtIso', v_now
    )
  );
end;
$$;

create or replace function public.rpc_adjust_stock(
  p_product_id text,
  p_mode text,
  p_amount integer,
  p_note text,
  p_actor_id uuid,
  p_actor_username text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prod public.products%rowtype;
  v_new_stock integer;
  v_delta integer;
  v_now timestamptz := now();
begin
  if auth.uid() is not null and not public.is_pos_admin() then
    raise exception 'Hanya Admin yang dapat mengubah stok.' using errcode = '42501';
  end if;

  select * into v_prod from public.products where id = p_product_id for update;
  if not found then
    raise exception 'Produk tidak ditemukan.' using errcode = 'P0002';
  end if;

  if p_mode = 'add' then
    v_new_stock := v_prod.stok + p_amount;
  elsif p_mode = 'subtract' then
    v_new_stock := v_prod.stok - p_amount;
  elsif p_mode = 'set' then
    v_new_stock := p_amount;
  else
    raise exception 'Mode perubahan stok tidak valid.' using errcode = 'P0001';
  end if;

  if v_new_stock < 0 then
    raise exception 'Stok tidak boleh menjadi minus (stok saat ini: %).', v_prod.stok using errcode = 'P0001';
  end if;

  v_delta := v_new_stock - v_prod.stok;
  if v_delta = 0 then
    return jsonb_build_object(
      'changed', false,
      'stok', v_prod.stok,
      'productName', v_prod.nama
    );
  end if;

  update public.products
    set stok = v_new_stock, updated_at = v_now
    where id = v_prod.id;

  insert into public.stock_logs (
    id, product_id, product_name, type, delta, stock_before, stock_after,
    note, actor_id, actor_username, transaction_id, created_at_iso
  ) values (
    'log_' || floor(extract(epoch from v_now) * 1000)::bigint::text || '_' || substr(md5(random()::text || clock_timestamp()::text), 1, 6),
    v_prod.id,
    v_prod.nama,
    case when v_delta > 0 then 'restock' else 'adjustment' end,
    v_delta,
    v_prod.stok,
    v_new_stock,
    coalesce(nullif(trim(p_note), ''), case when v_delta > 0 then 'Penambahan stok manual' else 'Pengurangan stok manual' end),
    p_actor_id,
    p_actor_username,
    null,
    v_now
  );

  return jsonb_build_object(
    'changed', true,
    'stok', v_new_stock,
    'productName', v_prod.nama,
    'delta', v_delta
  );
end;
$$;
