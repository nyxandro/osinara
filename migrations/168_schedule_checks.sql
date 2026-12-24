-- Проверка без модели становится приложением к расписанию (#638). Раньше монитор занимал собой всё расписание: его
-- next_run_at был временем проверки скрипта, поэтому следить можно было только из разговора, не дольше 14 дней, и дело не
-- могло проснуться одновременно и от события, и в свой срок. Теперь у проверки свой ритм (interval_minutes,
-- next_check_at), а next_run_at остаётся днём, когда агент смотрит сам в любом случае.
--
-- kind и condition — что проверяем: поисковый запрос к почте или Bash-скрипт.
-- position — что уже показано агенту: у скрипта отпечаток последнего вывода, у почты виденные письма. Её содержимое знает
-- только сама проверка. Новая отметка сначала лежит в запуске и переходит сюда, когда запуск закончился.
-- set_at — с какого времени следим по этому условию: всё, что подходило раньше, агент уже видел.
-- revision новый у каждого условия и никогда не повторяется, даже если проверку сняли и поставили снова: взгляд или
-- запуск, начатые по старому условию, не портят отметку нового.
-- taken_at — когда взгляд начали, looked_at — начало последнего доведённого до конца. Собственный день расписания ждёт
-- взгляда, начатого не раньше него: событие последних минут иначе пропало бы, а у однократного — навсегда.
-- trouble — почему проверка сейчас не смотрит: broken — ошибка в скрипте, access_lost — нет доступа к почте,
-- unavailable — песочница или сервис не отвечают. trouble_told — агенту об этом уже сказано; снимает только успех.
-- retries — сорванные подряд запуски по находке: следующая попытка откладывается всё дальше.
CREATE SEQUENCE agent_schedule_check_revisions AS integer;
CREATE TABLE agent_schedule_checks (
  schedule_id uuid PRIMARY KEY REFERENCES agent_schedules(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('mail', 'script')),
  condition text NOT NULL CHECK (char_length(condition) BETWEEN 1 AND 4000),
  interval_minutes integer NOT NULL CHECK (interval_minutes BETWEEN 5 AND 1440),
  revision integer NOT NULL DEFAULT nextval('agent_schedule_check_revisions'),
  set_at timestamptz NOT NULL,
  next_check_at timestamptz NOT NULL,
  taken_at timestamptz,
  looked_at timestamptz,
  position jsonb,
  quiet_checks integer NOT NULL DEFAULT 0 CHECK (quiet_checks >= 0),
  last_checked_at timestamptz,
  last_found_at timestamptz,
  trouble text CHECK (trouble IN ('broken', 'access_lost', 'unavailable')),
  trouble_since timestamptz,
  trouble_count integer NOT NULL DEFAULT 0 CHECK (trouble_count >= 0),
  trouble_told boolean NOT NULL DEFAULT false,
  last_error_code text CHECK (char_length(last_error_code) BETWEEN 1 AND 100),
  retries integer NOT NULL DEFAULT 0 CHECK (retries >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_schedule_checks_trouble_shape CHECK (
    (trouble IS NULL AND trouble_since IS NULL AND trouble_count = 0 AND NOT trouble_told AND last_error_code IS NULL)
    OR (trouble IS NOT NULL AND trouble_since IS NOT NULL AND trouble_count > 0)
  )
);
CREATE INDEX agent_schedule_checks_due ON agent_schedule_checks (next_check_at);

-- Прежний монитор: ритм его проверок переходит к проверке, а конец слежения становится собственным днём расписания.
INSERT INTO agent_schedule_checks (schedule_id, kind, condition, set_at, interval_minutes, next_check_at, last_checked_at)
SELECT id, 'script', check_command, created_at,
       least(1440, recurrence_interval * CASE recurrence_kind WHEN 'minutely' THEN 1 WHEN 'hourly' THEN 60 ELSE 1440 END),
       least(next_run_at, check_until), last_checked_at
  FROM agent_schedules WHERE check_command IS NOT NULL;
-- Однократное расписание с проверкой запускается и по находкам, и в свой день: предел запусков у него может быть больше
-- одного. Таблица проверок отдельная, поэтому за правилом «однократное без проверки — один запуск» следит код.
-- Прежнее правило монитора снимается до перевода: оно не допускает у него однократного расписания.
ALTER TABLE agent_schedules
  DROP CONSTRAINT agent_schedule_once_limit_valid,
  DROP CONSTRAINT agent_schedule_check_shape;
DELETE FROM agent_schedule_runs run USING agent_schedules schedule
 WHERE schedule.id = run.schedule_id AND schedule.check_command IS NOT NULL AND run.status = 'claimed';
UPDATE agent_schedules
   SET recurrence_kind = 'once', recurrence_interval = 1, recurrence_days_of_week = NULL, next_run_at = check_until,
       recurrence_anchor_at = check_until, recurrence_anchor_local = check_until AT TIME ZONE timezone, occurrence_index = 0
 WHERE check_command IS NOT NULL;

ALTER TABLE agent_schedules
  DROP COLUMN check_command,
  DROP COLUMN check_until,
  DROP COLUMN check_failures,
  DROP COLUMN check_unavailable,
  DROP COLUMN last_checked_at,
  DROP COLUMN last_check_error_code;

-- Долгое молчание (#638). silent_runs — запуски подряд, после которых человек ничего не получил; silent_since — время
-- первого из них. idle_reviews — сколько раз за эту тишину агента уже спросили, нужен ли сценарий; idle_review_at и
-- idle_review_runs — когда и на каком счёте спросили в последний раз. Порог следующего вопроса растёт с каждым.
-- idle_notice — о чём человеку напишет сам сервер: ask — агент промолчал там, где обязан был спросить; paused — агент
-- выключил молчащее расписание и не сказал об этом.
ALTER TABLE agent_schedules
  ADD COLUMN silent_runs integer NOT NULL DEFAULT 0 CHECK (silent_runs >= 0),
  ADD COLUMN silent_since timestamptz,
  ADD COLUMN idle_reviews integer NOT NULL DEFAULT 0 CHECK (idle_reviews >= 0),
  ADD COLUMN idle_review_at timestamptz,
  ADD COLUMN idle_review_runs integer NOT NULL DEFAULT 0 CHECK (idle_review_runs >= 0),
  ADD COLUMN idle_notice text CHECK (idle_notice IN ('ask', 'paused')),
  ADD CONSTRAINT agent_schedule_silence_shape CHECK ((silent_runs = 0) = (silent_since IS NULL));

-- outcome — чем кончился запуск для человека; пусто у запусков до этого выпуска, у сбоя и у идущего.
-- reached_person — запуск уже отправил что-то инструментом: тогда ход без текста не считается молчанием.
-- idle_review — в этом запуске агента спрашивали, нужен ли сценарий; person_must_hear — и велели написать человеку.
-- paused_itself — запуск сам поставил своё расписание на паузу; паузу человека по одному расписанию от неё не отличить.
ALTER TABLE agent_schedule_runs
  ADD COLUMN check_position jsonb,
  ADD COLUMN check_revision integer,
  ADD COLUMN outcome text CHECK (outcome IN ('delivered', 'offered', 'silent', 'withdrawn')),
  ADD COLUMN reached_person boolean NOT NULL DEFAULT false,
  ADD COLUMN idle_review boolean NOT NULL DEFAULT false,
  ADD COLUMN person_must_hear boolean NOT NULL DEFAULT false,
  ADD COLUMN paused_itself boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT agent_schedule_runs_check_trigger_check,
  ADD CONSTRAINT agent_schedule_runs_check_trigger_check
    CHECK (check_trigger IN ('fired', 'failed', 'expired', 'access_lost', 'unavailable'));

-- Счёт тишины для отдельных сценариев за прошлое: доставки в них видны по записям. Без этого сценарии, которые молчат
-- месяцами, получили бы первый вопрос только через неделю-две после выпуска.
WITH runs AS (
  SELECT run.schedule_id, run.scheduled_for,
         EXISTS (SELECT 1 FROM proactive_deliveries delivery WHERE delivery.source_kind = 'agent_schedule' AND delivery.source_id = run.id) AS told
    FROM agent_schedule_runs run
   WHERE run.status = 'completed'
), quiet AS (
  SELECT runs.schedule_id, count(*)::integer AS silent_runs, min(runs.scheduled_for) AS silent_since
    FROM runs
   WHERE NOT runs.told
     AND runs.scheduled_for > coalesce((SELECT max(said.scheduled_for) FROM runs said WHERE said.schedule_id = runs.schedule_id AND said.told), '-infinity')
   GROUP BY runs.schedule_id
)
UPDATE agent_schedules AS schedule
   SET silent_runs = quiet.silent_runs, silent_since = quiet.silent_since
  FROM quiet
 WHERE quiet.schedule_id = schedule.id AND schedule.execution_context = 'isolated' AND schedule.status IN ('active', 'leased');

-- Вопрос сервера о молчащем сценарии, когда агент не задал его сам.
ALTER TYPE proactive_delivery_source_kind ADD VALUE 'schedule_idle_notice';
