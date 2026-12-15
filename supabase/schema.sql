-- =====================================================================
--  ¿VERDAD O RETO? 2.0 — Esquema de base de datos para Supabase
--  Copia TODO este archivo en Supabase > SQL Editor y pulsa "Run".
--  Se puede ejecutar varias veces: borra y vuelve a crear todo.
-- =====================================================================

create extension if not exists pgcrypto;

drop function if exists public.create_game(text, text[], text[], int, int, text) cascade;
drop function if exists public.get_state(text, text) cascade;
drop function if exists public.claim_player(text, uuid, text) cascade;
drop function if exists public.release_player(uuid, text, uuid) cascade;
drop function if exists public.add_player(uuid, text, text) cascade;
drop function if exists public.start_game(uuid, text) cascade;
drop function if exists public.choose_card(uuid, text, uuid, text, int, text, text) cascade;
drop function if exists public.swap_card(uuid, text, uuid, text, text, text) cascade;
drop function if exists public.start_voting(uuid, text, uuid) cascade;
drop function if exists public.cast_vote(uuid, text, uuid, boolean, boolean) cascade;
drop function if exists public.resolve_turn(uuid, text, uuid) cascade;
drop function if exists public.next_turn(uuid, text, uuid) cascade;
drop function if exists public.rematch(uuid, text) cascade;
drop function if exists public._auth(uuid, text) cascade;
drop function if exists public._try_resolve(uuid) cascade;
drop function if exists public._new_turn(uuid) cascade;
drop function if exists public._new_code() cascade;

drop table if exists public.votes cascade;
drop table if exists public.turns cascade;
drop table if exists public.player_secrets cascade;
drop table if exists public.players cascade;
drop table if exists public.games cascade;
-- La tabla de reportes NO se borra: sirve para revisar retos que no gustan.

-- ---------------------------------------------------------------------
--  TABLAS
-- ---------------------------------------------------------------------
create table public.games (
  id                uuid primary key default gen_random_uuid(),
  code              text unique not null,
  status            text not null default 'lobby' check (status in ('lobby','playing','finished')),
  categories        text[] not null,
  total_rounds      int not null check (total_rounds between 1 and 20),
  passes_per_player int not null default 2 check (passes_per_player between 0 and 5),
  current_round     int not null default 0,
  turn_index        int not null default 0,
  turn_order        uuid[] not null default '{}',
  current_turn_id   uuid,
  used_cards        text[] not null default '{}',
  rematch_code      text,
  created_at        timestamptz not null default now()
);

create table public.players (
  id          uuid primary key default gen_random_uuid(),
  game_id     uuid not null references public.games(id) on delete cascade,
  name        text not null,
  position    int not null,
  claimed     boolean not null default false,
  is_host     boolean not null default false,
  score       int not null default 0,
  passes_left int not null default 2
);
create unique index players_game_name on public.players (game_id, lower(name));

-- Token secreto de cada dispositivo (nunca se envía a los demás jugadores)
create table public.player_secrets (
  player_id uuid primary key references public.players(id) on delete cascade,
  token     text not null
);

create table public.turns (
  id            uuid primary key default gen_random_uuid(),
  game_id       uuid not null references public.games(id) on delete cascade,
  round         int not null,
  player_id     uuid not null references public.players(id) on delete cascade,
  status        text not null default 'choosing'
                check (status in ('choosing','doing','voting','resolved','skipped')),
  kind          text check (kind in ('verdad','reto')),
  difficulty    int check (difficulty between 1 and 3),
  card_id       text,
  card_text     text,
  passes_used   int not null default 0,
  vote_deadline timestamptz,
  vote_count    int not null default 0,
  yes_votes     int not null default 0,
  no_votes      int not null default 0,
  stars         int not null default 0,
  approved      boolean,
  points        int not null default 0,
  created_at    timestamptz not null default now()
);

create table public.votes (
  turn_id   uuid not null references public.turns(id) on delete cascade,
  player_id uuid not null references public.players(id) on delete cascade,
  approve   boolean not null,
  star      boolean not null default false,
  primary key (turn_id, player_id)
);

create table if not exists public.reports (
  id         bigserial primary key,
  card_id    text not null,
  card_text  text,
  created_at timestamptz not null default now()
);

-- Seguridad: nadie puede leer ni escribir las tablas directamente.
-- Todo pasa por las funciones de abajo, que comprueban permisos.
alter table public.games          enable row level security;
alter table public.players        enable row level security;
alter table public.player_secrets enable row level security;
alter table public.turns          enable row level security;
alter table public.votes          enable row level security;
alter table public.reports        enable row level security;
revoke all on public.games, public.players, public.player_secrets,
              public.turns, public.votes, public.reports from anon, authenticated;

-- ---------------------------------------------------------------------
--  FUNCIONES INTERNAS
-- ---------------------------------------------------------------------

-- Comprueba que el token corresponde al jugador
create function public._auth(p_player uuid, p_token text)
returns public.players language plpgsql security definer set search_path = public as $$
declare v public.players;
begin
  select p.* into v from players p join player_secrets s on s.player_id = p.id
   where p.id = p_player and s.token = p_token;
  if not found then raise exception 'No tienes permiso para hacer esto'; end if;
  return v;
end $$;

-- Código de partida corto y fácil de leer (sin 0/O, 1/I/L)
create function public._new_code()
returns text language plpgsql security definer set search_path = public as $$
declare
  alphabet text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  c text;
begin
  loop
    c := '';
    for i in 1..5 loop
      c := c || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
    end loop;
    exit when not exists (select 1 from games where code = c);
  end loop;
  return c;
end $$;

-- Crea el turno del jugador al que le toca
create function public._new_turn(p_game uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare g games; t uuid;
begin
  select * into g from games where id = p_game;
  insert into turns (game_id, round, player_id)
  values (g.id, g.current_round, g.turn_order[g.turn_index + 1])
  returning id into t;
  update games set current_turn_id = t where id = g.id;
  return t;
end $$;

-- Cierra la votación si han votado todos o se acabó el tiempo
create function public._try_resolve(p_turn uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t turns; voters int; y int; n int; s int; ok boolean; pts int;
begin
  select * into t from turns where id = p_turn for update;
  if t.status <> 'voting' then return; end if;

  select count(*) into voters from players
   where game_id = t.game_id and claimed and id <> t.player_id;
  select count(*) filter (where approve), count(*) filter (where not approve),
         count(*) filter (where star)
    into y, n, s from votes where turn_id = t.id;

  if (y + n) < voters and now() < t.vote_deadline then return; end if;

  ok  := y >= n;                         -- el empate favorece al jugador
  pts := case when ok then t.difficulty else 0 end;
  if ok and s > 0 and s * 2 >= greatest(y + n, 1) then
    pts := pts + 1;                      -- bonus si la mitad o más da estrella
  end if;

  update turns set status = 'resolved', approved = ok, points = pts,
                   yes_votes = y, no_votes = n, stars = s
   where id = t.id;
  update players set score = score + pts where id = t.player_id;
end $$;

-- ---------------------------------------------------------------------
--  FUNCIONES PÚBLICAS (las llama la app)
-- ---------------------------------------------------------------------

create function public.create_game(
  p_host_name text, p_names text[], p_categories text[],
  p_rounds int, p_passes int, p_token text)
returns json language plpgsql security definer set search_path = public as $$
declare
  g uuid; c text; host uuid; nm text; pos int := 0; names text[] := '{}';
  allowed text[] := array['salseo','retos','probable','prefieres','actua','redes','memes'];
begin
  -- Limpieza: las partidas se borran a las 24 horas
  delete from games where created_at < now() - interval '24 hours';

  if p_token is null or length(p_token) < 16 then raise exception 'Token no válido'; end if;
  if coalesce(array_length(p_categories, 1), 0) = 0 or not (p_categories <@ allowed) then
    raise exception 'Elige al menos una categoría';
  end if;
  if p_rounds is null or p_rounds not between 1 and 20 then raise exception 'Rondas no válidas'; end if;

  foreach nm in array array_prepend(p_host_name, coalesce(p_names, '{}')) loop
    nm := btrim(nm);
    continue when nm = '';
    if length(nm) > 20 then raise exception 'El nombre "%" es demasiado largo', nm; end if;
    if exists (select 1 from unnest(names) x where lower(x) = lower(nm)) then
      raise exception 'El nombre "%" está repetido', nm;
    end if;
    names := names || nm;
  end loop;
  if btrim(coalesce(p_host_name, '')) = '' then raise exception 'Escribe tu nombre'; end if;
  if array_length(names, 1) < 2 then raise exception 'Hacen falta al menos 2 jugadores'; end if;
  if array_length(names, 1) > 12 then raise exception 'Máximo 12 jugadores'; end if;

  c := _new_code();
  insert into games (code, categories, total_rounds, passes_per_player)
  values (c, p_categories, p_rounds, coalesce(p_passes, 2)) returning id into g;

  foreach nm in array names loop
    insert into players (game_id, name, position, claimed, is_host)
    values (g, nm, pos, pos = 0, pos = 0)
    returning id into host;
    if pos = 0 then
      insert into player_secrets values (host, p_token);
    end if;
    pos := pos + 1;
  end loop;

  return json_build_object('code', c);
end $$;

-- Devuelve todo lo que la app necesita pintar
create function public.get_state(p_code text, p_token text)
returns json language plpgsql security definer set search_path = public as $$
declare g games; me uuid; res json;
begin
  select * into g from games where code = upper(btrim(p_code));
  if not found then return null; end if;

  -- Si el tiempo de votación ha pasado, se cierra aquí
  if g.current_turn_id is not null then perform _try_resolve(g.current_turn_id); end if;

  select p.id into me from players p join player_secrets s on s.player_id = p.id
   where p.game_id = g.id and s.token = p_token;

  select json_build_object(
    'server_now', now(),
    'me', me,
    'game', json_build_object(
       'id', g.id, 'code', g.code, 'status', g.status, 'categories', g.categories,
       'total_rounds', g.total_rounds, 'passes_per_player', g.passes_per_player,
       'current_round', g.current_round, 'turn_order', g.turn_order,
       'used_cards', g.used_cards, 'rematch_code', g.rematch_code),
    'players', (select coalesce(json_agg(json_build_object(
       'id', p.id, 'name', p.name, 'claimed', p.claimed, 'is_host', p.is_host,
       'score', p.score, 'passes_left', p.passes_left) order by p.position), '[]')
       from players p where p.game_id = g.id),
    'turn', (select row_to_json(t) from (
       select id, round, player_id, status, kind, difficulty, card_id, card_text,
              vote_deadline, vote_count, yes_votes, no_votes, stars, approved, points,
              (select coalesce(json_agg(v.player_id), '[]') from votes v where v.turn_id = tt.id) as voted
         from turns tt where tt.id = g.current_turn_id) t),
    'history', (select coalesce(json_agg(json_build_object(
       'player_id', t.player_id, 'kind', t.kind, 'difficulty', t.difficulty,
       'approved', t.approved, 'stars', t.stars, 'points', t.points,
       'passes_used', t.passes_used, 'status', t.status, 'card_id', t.card_id)
       order by t.created_at), '[]')
       from turns t where t.game_id = g.id and t.status in ('resolved','skipped'))
  ) into res;
  return res;
end $$;

-- Un jugador elige su nombre al entrar por el enlace
create function public.claim_player(p_code text, p_player uuid, p_token text)
returns void language plpgsql security definer set search_path = public as $$
declare p players; g games;
begin
  if p_token is null or length(p_token) < 16 then raise exception 'Token no válido'; end if;
  select * into g from games where code = upper(btrim(p_code));
  if not found then raise exception 'La partida no existe'; end if;
  if g.status = 'finished' then raise exception 'La partida ya ha terminado'; end if;
  select * into p from players where id = p_player and game_id = g.id for update;
  if not found then raise exception 'Ese jugador no existe'; end if;
  if p.claimed then
    if exists (select 1 from player_secrets where player_id = p.id and token = p_token) then return; end if;
    raise exception 'Alguien ya ha entrado como %', p.name;
  end if;
  if exists (select 1 from players x join player_secrets s on s.player_id = x.id
              where x.game_id = g.id and s.token = p_token) then
    raise exception 'Este móvil ya está dentro de la partida con otro nombre';
  end if;
  update players set claimed = true where id = p.id;
  insert into player_secrets values (p.id, p_token)
    on conflict (player_id) do update set token = excluded.token;
end $$;

-- El anfitrión libera un nombre (por si alguien cambia de móvil)
create function public.release_player(p_player uuid, p_token text, p_target uuid)
returns void language plpgsql security definer set search_path = public as $$
declare me players;
begin
  me := _auth(p_player, p_token);
  if not me.is_host then raise exception 'Solo quien ha creado la partida puede hacer esto'; end if;
  if p_target = me.id then raise exception 'No puedes liberarte a ti mismo'; end if;
  update players set claimed = false where id = p_target and game_id = me.game_id;
  delete from player_secrets where player_id = p_target;
end $$;

-- El anfitrión añade a alguien en la sala de espera
create function public.add_player(p_player uuid, p_token text, p_name text)
returns void language plpgsql security definer set search_path = public as $$
declare me players; nm text := btrim(p_name);
begin
  me := _auth(p_player, p_token);
  if not me.is_host then raise exception 'Solo quien ha creado la partida puede hacer esto'; end if;
  if (select status from games where id = me.game_id) <> 'lobby' then
    raise exception 'La partida ya ha empezado';
  end if;
  if nm = '' or length(nm) > 20 then raise exception 'Nombre no válido'; end if;
  if (select count(*) from players where game_id = me.game_id) >= 12 then
    raise exception 'Máximo 12 jugadores';
  end if;
  if exists (select 1 from players where game_id = me.game_id and lower(name) = lower(nm)) then
    raise exception 'Ese nombre ya está en la partida';
  end if;
  insert into players (game_id, name, position)
  values (me.game_id, nm, (select max(position) + 1 from players where game_id = me.game_id));
end $$;

create function public.start_game(p_player uuid, p_token text)
returns void language plpgsql security definer set search_path = public as $$
declare me players; g games; n int;
begin
  me := _auth(p_player, p_token);
  if not me.is_host then raise exception 'Solo quien ha creado la partida puede empezarla'; end if;
  select * into g from games where id = me.game_id for update;
  if g.status <> 'lobby' then return; end if;
  select count(*) into n from players where game_id = g.id and claimed;
  if n < 2 then raise exception 'Tienen que haber entrado al menos 2 jugadores'; end if;

  delete from players where game_id = g.id and not claimed;   -- quien no ha entrado no juega
  update players set passes_left = g.passes_per_player, score = 0 where game_id = g.id;
  update games set status = 'playing', current_round = 1, turn_index = 0,
         turn_order = (select array_agg(id order by random()) from players where game_id = g.id)
   where id = g.id;
  perform _new_turn(g.id);
end $$;

-- El jugador del turno ha elegido verdad/reto + dificultad y la app ha sacado carta
create function public.choose_card(p_player uuid, p_token text, p_turn uuid,
                                   p_kind text, p_difficulty int, p_card_id text, p_card_text text)
returns void language plpgsql security definer set search_path = public as $$
declare me players; t turns;
begin
  me := _auth(p_player, p_token);
  select * into t from turns where id = p_turn for update;
  if t.player_id <> me.id then raise exception 'No es tu turno'; end if;
  if t.status <> 'choosing' then return; end if;
  if p_kind not in ('verdad','reto') or p_difficulty not between 1 and 3 then
    raise exception 'Elección no válida';
  end if;
  update turns set status = 'doing', kind = p_kind, difficulty = p_difficulty,
         card_id = left(p_card_id, 40), card_text = left(p_card_text, 400)
   where id = t.id;
  update games set used_cards = array_append(used_cards, left(p_card_id, 40)) where id = t.game_id;
end $$;

-- Cambiar carta: con comodín ('pass') o reportándola ('report', gratis)
create function public.swap_card(p_player uuid, p_token text, p_turn uuid,
                                 p_reason text, p_card_id text, p_card_text text)
returns void language plpgsql security definer set search_path = public as $$
declare me players; t turns;
begin
  me := _auth(p_player, p_token);
  select * into t from turns where id = p_turn for update;
  if t.player_id <> me.id then raise exception 'No es tu turno'; end if;
  if t.status <> 'doing' then raise exception 'Ya no se puede cambiar la carta'; end if;
  if p_reason = 'pass' then
    if me.passes_left <= 0 then raise exception 'No te quedan comodines'; end if;
    update players set passes_left = passes_left - 1 where id = me.id;
    update turns set passes_used = passes_used + 1 where id = t.id;
  elsif p_reason = 'report' then
    insert into reports (card_id, card_text) values (t.card_id, t.card_text);
  else
    raise exception 'Motivo no válido';
  end if;
  update turns set card_id = left(p_card_id, 40), card_text = left(p_card_text, 400) where id = t.id;
  update games set used_cards = array_append(used_cards, left(p_card_id, 40)) where id = t.game_id;
end $$;

-- "¡Hecho!" → empieza la votación (25 segundos)
create function public.start_voting(p_player uuid, p_token text, p_turn uuid)
returns void language plpgsql security definer set search_path = public as $$
declare me players; t turns;
begin
  me := _auth(p_player, p_token);
  select * into t from turns where id = p_turn for update;
  if t.player_id <> me.id then raise exception 'No es tu turno'; end if;
  if t.status <> 'doing' then return; end if;
  update turns set status = 'voting', vote_deadline = now() + interval '25 seconds' where id = t.id;
  perform _try_resolve(t.id);   -- por si no hay nadie más que vote
end $$;

create function public.cast_vote(p_player uuid, p_token text, p_turn uuid,
                                 p_approve boolean, p_star boolean)
returns void language plpgsql security definer set search_path = public as $$
declare me players; t turns;
begin
  me := _auth(p_player, p_token);
  select * into t from turns where id = p_turn;
  if t.game_id <> me.game_id then raise exception 'Turno no válido'; end if;
  if t.player_id = me.id then raise exception 'No puedes votarte a ti mismo'; end if;
  if t.status <> 'voting' then raise exception 'La votación ya está cerrada'; end if;
  insert into votes (turn_id, player_id, approve, star)
  values (t.id, me.id, p_approve, coalesce(p_star, false))
  on conflict (turn_id, player_id) do update set approve = excluded.approve, star = excluded.star;
  update turns set vote_count = (select count(*) from votes where turn_id = t.id) where id = t.id;
  perform _try_resolve(t.id);
end $$;

create function public.resolve_turn(p_player uuid, p_token text, p_turn uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform _auth(p_player, p_token);
  perform _try_resolve(p_turn);
end $$;

-- Pasar al siguiente turno (el anfitrión puede saltar un turno atascado)
create function public.next_turn(p_player uuid, p_token text, p_turn uuid)
returns void language plpgsql security definer set search_path = public as $$
declare me players; g games; t turns; n int;
begin
  me := _auth(p_player, p_token);
  select * into g from games where id = me.game_id for update;
  if g.status <> 'playing' or g.current_turn_id is distinct from p_turn then return; end if;
  select * into t from turns where id = p_turn for update;

  if t.status <> 'resolved' then
    if not me.is_host then raise exception 'Todavía no ha terminado este turno'; end if;
    update turns set status = 'skipped' where id = t.id;
  elsif t.player_id <> me.id and not me.is_host then
    raise exception 'Solo el jugador del turno o el anfitrión pueden pasar turno';
  end if;

  n := array_length(g.turn_order, 1);
  if g.turn_index + 1 >= n then
    if g.current_round >= g.total_rounds then
      update games set status = 'finished', current_turn_id = null where id = g.id;
      return;
    end if;
    update games set turn_index = 0, current_round = current_round + 1 where id = g.id;
  else
    update games set turn_index = turn_index + 1 where id = g.id;
  end if;
  perform _new_turn(g.id);
end $$;

-- Revancha: misma gente y mismas opciones, todos entran automáticamente
create function public.rematch(p_player uuid, p_token text)
returns json language plpgsql security definer set search_path = public as $$
declare me players; g games; ng uuid; c text; p record; np uuid;
begin
  me := _auth(p_player, p_token);
  if not me.is_host then raise exception 'Solo el anfitrión puede pedir la revancha'; end if;
  select * into g from games where id = me.game_id for update;
  if g.rematch_code is not null then return json_build_object('code', g.rematch_code); end if;
  if g.status <> 'finished' then raise exception 'La partida no ha terminado'; end if;

  c := _new_code();
  insert into games (code, categories, total_rounds, passes_per_player)
  values (c, g.categories, g.total_rounds, g.passes_per_player) returning id into ng;
  for p in select x.*, s.token from players x left join player_secrets s on s.player_id = x.id
            where x.game_id = g.id order by x.position loop
    insert into players (game_id, name, position, claimed, is_host)
    values (ng, p.name, p.position, p.token is not null, p.is_host) returning id into np;
    if p.token is not null then insert into player_secrets values (np, p.token); end if;
  end loop;
  update games set rematch_code = c where id = g.id;
  return json_build_object('code', c);
end $$;

-- Permisos: la app (rol "anon") solo puede llamar a estas funciones
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function
  public.create_game(text, text[], text[], int, int, text),
  public.get_state(text, text),
  public.claim_player(text, uuid, text),
  public.release_player(uuid, text, uuid),
  public.add_player(uuid, text, text),
  public.start_game(uuid, text),
  public.choose_card(uuid, text, uuid, text, int, text, text),
  public.swap_card(uuid, text, uuid, text, text, text),
  public.start_voting(uuid, text, uuid),
  public.cast_vote(uuid, text, uuid, boolean, boolean),
  public.resolve_turn(uuid, text, uuid),
  public.next_turn(uuid, text, uuid),
  public.rematch(uuid, text)
to anon, authenticated;
