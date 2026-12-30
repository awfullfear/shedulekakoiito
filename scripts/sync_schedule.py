#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Auto-sync Mabiu Schedule from Yandex.Disk to schedule.json.
Runs locally or via GitHub Actions.
"""

import os
import sys
import time
import json
import re
import datetime
import urllib.request
import urllib.parse

try:
    import openpyxl
except ImportError:
    os.system(f'{sys.executable} -m pip install openpyxl')
    import openpyxl

PUBLIC_KEY = 'https://disk.yandex.ru/d/7XafcYMVe1ec7g'
ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_APP_DIR = os.path.join(ROOT_DIR, 'web_app')
SCHEDULE_JSON_PATH = os.path.join(WEB_APP_DIR, 'schedule.json')
DATA_SCHEDULE_JSON_PATH = os.path.join(WEB_APP_DIR, 'data', 'schedule.json')
EXAMS_JSON_PATH = os.path.join(WEB_APP_DIR, 'data', 'exams.json')

def _find_curl():
    import shutil
    return shutil.which('curl') or shutil.which('curl.exe') or 'curl'

MONTHS = 'январь февраль март апрель май июнь июль август сентябрь октябрь ноябрь декабрь'.split()


def read_disk_folder(path):
    query = urllib.parse.urlencode({'public_key': PUBLIC_KEY, 'limit': 100, 'path': path})
    api_url = 'https://cloud-api.yandex.net/v1/disk/public/resources?' + query
    data = None
    curl_bin = _find_curl()
    import subprocess
    for attempt in range(3):
        try:
            res = subprocess.run([curl_bin, '-4', '-fsS', '-L', '--connect-timeout', '10', '--max-time', '35', api_url], capture_output=True, text=True, encoding='utf-8')
            if res.returncode == 0 and res.stdout and res.stdout.startswith('{'):
                data = json.loads(res.stdout)
                if data: break
        except Exception:
            pass
        if not data:
            try:
                req = urllib.request.Request(api_url, headers={'User-Agent': 'Mozilla/5.0'})
                with urllib.request.urlopen(req, timeout=15) as resp:
                    raw_b = resp.read().decode('utf-8')
                    if raw_b.startswith('{'):
                        data = json.loads(raw_b)
                        if data: break
            except Exception:
                pass
        time.sleep(1)
    if not data:
        raise RuntimeError('Could not read the public Yandex.Disk folder')
    if '_embedded' not in data:
        raise RuntimeError(f'Cannot list Yandex.Disk folder {path}')
    return data['_embedded']['items']


def fetch_yandex_disk_items(extensions=('.xlsx',)):
    items = read_disk_folder('/')
    today = get_msk_today_date()
    relevant = {MONTHS[(today.month - 1 + offset) % 12] for offset in (-1, 0, 1)}
    for folder in list(items):
        if folder.get('type') == 'dir' and folder['name'].strip().lower() in relevant:
            items.extend(read_disk_folder(folder['path']))
    files = [item for item in items if item.get('file') and item['name'].lower().endswith(extensions)]
    return sorted(files, key=lambda item: item.get('modified', ''), reverse=True)


def download_file(file_url, dest_path):
    if os.path.exists(dest_path):
        try:
            os.remove(dest_path)
        except Exception:
            pass
    try:
        import subprocess
        curl_bin = _find_curl()
        for _ in range(3):
            res = subprocess.run([curl_bin, '-4', '-fsS', '-L', '--max-time', '45', '-o', dest_path, file_url])
            if res.returncode == 0 and os.path.exists(dest_path) and os.path.getsize(dest_path) > 0:
                return os.path.getsize(dest_path)
    except Exception:
        pass
    try:
        req = urllib.request.Request(file_url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=15) as resp:
            content = resp.read()
            with open(dest_path, 'wb') as f:
                f.write(content)
        return len(content)
    except Exception:
        raise

def parse_date(v):
    if not v: return None
    if isinstance(v, (datetime.datetime, datetime.date)): return v.strftime('%Y-%m-%d')
    if isinstance(v, (int, float)) and 40000 < v < 60000:
        d = datetime.date(1899, 12, 30) + datetime.timedelta(days=int(v))
        return d.strftime('%Y-%m-%d')
    s = str(v).strip()
    m1 = re.match(r'^(\d{4})-(\d{1,2})-(\d{1,2})', s)
    if m1: return f'{m1.group(1)}-{int(m1.group(2)):02d}-{int(m1.group(3)):02d}'
    m2 = re.match(r'^(\d{1,2})\.(\d{1,2})\.(\d{2,4})', s)
    if m2:
        y = int(m2.group(3))
        if y < 100: y += 2000
        return f'{y}-{int(m2.group(2)):02d}-{int(m2.group(1)):02d}'
    return None

def get_pair_num(t):
    clean = t.replace(':', '.').replace(' ', '')
    if clean.startswith('9.00') or clean.startswith('09.00'): return '1 пара'
    if clean.startswith('10.30'): return '2 пара'
    if clean.startswith('12.05'): return '3 пара'
    if clean.startswith('13.45'): return '4 пара'
    if clean.startswith('15.20'): return '5 пара'
    if clean.startswith('16.55'): return '6 пара'
    if clean.startswith('18.30'): return '7 пара'
    if clean.startswith('20.00'): return '8 пара'
    return ''

LESSON_TYPE_RE = re.compile(
    r'\(\s*(практическ(?:ое|ие)\s+заняти[ея]|практ\.?\s*заняти[ея]|практик[аи]|практ|пр\.?\s*з|пр|лекци[яи]|лекц|лек|семинарск(?:ое|ие)\s+заняти[ея]|семинары|семинар|сем|лабораторн(?:ая|ые)\s+работ[аы]|лабораторн(?:ая|ые)|лаб|дифференцированн(?:ый)?\s*зач[её]т|диф\.?\s*зач[её]т|зач[её]т|экзамен|экз|консультаци[яи]|конс)\.?\s*\)',
    re.I,
)
TEACHER_END_RE = re.compile(r'([А-ЯЁа-яё][а-яё]{1,}\s+[А-ЯЁ]\.+\s*[А-ЯЁ]\.*)\s*$')

def normalize_lesson_type(raw_type):
    if not raw_type:
        return ''
    t = str(raw_type).strip().lower()
    if t.startswith('лек'): return 'Лекция'
    if t.startswith('пр'): return 'Практическое занятие'
    if t.startswith('сем'): return 'Семинар'
    if t.startswith('лаб'): return 'Лабораторная'
    if 'зач' in t: return 'Зачёт'
    if t.startswith('экз'): return 'Экзамен'
    if t.startswith('конс'): return 'Консультация'
    return str(raw_type).strip()

def clean_subject_text(text):
    cleaned = re.sub(r'\s+', ' ', str(text or ''))
    cleaned = re.sub(r'\s+([,.;:!?])', r'\1', cleaned)
    cleaned = re.sub(r'^[,.;:\s-]+|[,;\s-]+$', '', cleaned)
    return cleaned.strip()

def parse_lesson_content(raw):
    text = str(raw or '').strip()
    room = ''
    teacher = ''
    ltype = ''

    rm = re.search(r'(?:,\s*)?(?:(?:Ауд\.?|АУд\.?)\s*[\w\d/а-яёА-ЯЁ.-]*\s*(?:\([^)]+\))?|(?:Актовый\s*зал|Конференц[- ]*зал|Спорт\.?\s*зал|Он[- ]*лайн|ДО)(?:\s*\([^)]+\))?|\((?:Конференц[- ]*зал|Актовый\s*зал)\))\s*$', text, re.I)
    if rm:
        room = rm.group(0).lstrip(',').strip()
        text = text[:len(text) - len(rm.group(0))].strip()
        room = re.sub(r'(\d+)\.+$', r'\1', room).strip()
        if re.match(r'^(?:Ауд\.?|АУд\.?)\s*$', room, re.I):
            room = ''

    def _collect_and_strip_type(m):
        nonlocal ltype
        if not ltype:
            ltype = normalize_lesson_type(m.group(1))
        return ' '

    text = clean_subject_text(LESSON_TYPE_RE.sub(_collect_and_strip_type, text))

    th = TEACHER_END_RE.search(text)
    if th:
        teacher = th.group(1).strip()
        text = text[:len(text) - len(th.group(0))].strip()
        teacher = re.sub(r'\.{2,}$', '.', teacher).strip()

    clean_subj = clean_subject_text(text) or str(raw or '').strip()
    return clean_subj, ltype, room, teacher

HISTORY_RETENTION_DAYS = 7
MSK_TZ = datetime.timezone(datetime.timedelta(hours=3))

def get_msk_today_date():
    return datetime.datetime.now(MSK_TZ).date()

def get_retention_cutoff(today_date=None, retain_days=HISTORY_RETENTION_DAYS):
    d = today_date or get_msk_today_date()
    return (d - datetime.timedelta(days=retain_days)).strftime('%Y-%m-%d')

def collect_covered_dates(data):
    dates = set()
    if not isinstance(data, dict):
        return dates
    for d in data.get('coveredDates') or []:
        if d:
            dates.add(d)
    for gdata in (data.get('schedules') or {}).values():
        if isinstance(gdata, dict):
            days = gdata.get('days') or {}
            dates.update(days.keys())
    return dates

def prune_schedule_data(data, cutoff_str):
    if not isinstance(data, dict):
        return data
    pruned_schedules = {}
    for g, gdata in (data.get('schedules') or {}).items():
        if not isinstance(gdata, dict):
            continue
        days = gdata.get('days') or {}
        kept_days = {d: lessons for d, lessons in sorted(days.items()) if d >= cutoff_str}
        pruned_schedules[g] = {'days': kept_days}
    covered = sorted(d for d in collect_covered_dates(data) if d >= cutoff_str)
    out = dict(data)
    out['schedules'] = pruned_schedules
    out['coveredDates'] = covered
    return out

def merge_schedules(base_data, incoming_data, cutoff_str):
    if not incoming_data or not incoming_data.get('schedules'):
        return prune_schedule_data(base_data, cutoff_str) if base_data else incoming_data
    if not base_data or not base_data.get('schedules'):
        return prune_schedule_data(incoming_data, cutoff_str)

    covered = collect_covered_dates(base_data) | collect_covered_dates(incoming_data)

    merged_schedules = {}
    base_scheds = base_data.get('schedules') or {}
    inc_scheds = incoming_data.get('schedules') or {}

    incoming_groups = list(incoming_data.get('groups') or [])
    merged_groups = list(incoming_groups)
    for g in base_data.get('groups') or []:
        if g not in merged_groups:
            has_retained = any(d >= cutoff_str for d in (base_scheds.get(g, {}).get('days') or {}))
            if has_retained:
                merged_groups.append(g)

    all_group_keys = set(merged_groups) | set(base_scheds.keys()) | set(inc_scheds.keys())
    for g in all_group_keys:
        merged_days = {}
        for d, lessons in (base_scheds.get(g, {}).get('days') or {}).items():
            if d >= cutoff_str:
                merged_days[d] = lessons
        for d, lessons in (inc_scheds.get(g, {}).get('days') or {}).items():
            if d >= cutoff_str:
                merged_days[d] = lessons
        if g in incoming_groups or merged_days:
            merged_schedules[g] = {'days': dict(sorted(merged_days.items()))}

    merged_covered = sorted(d for d in covered if d >= cutoff_str)
    out = dict(base_data)
    out.update(incoming_data)
    out['lastUpdated'] = max(base_data.get('lastUpdated') or 0, incoming_data.get('lastUpdated') or 0)
    out['groups'] = merged_groups
    out['coveredDates'] = merged_covered
    out['schedules'] = merged_schedules
    return out

def count_recent_workdays(data, today_date=None):
    today = today_date or get_msk_today_date()
    covered = collect_covered_dates(data)
    recent_workdays = 0
    for offset in range(7):
        d = today - datetime.timedelta(days=offset)
        if d.isoweekday() != 7 and d.strftime('%Y-%m-%d') in covered:
            recent_workdays += 1
    return recent_workdays

def needs_recent_coverage(data, today_date=None):
    today = today_date or get_msk_today_date()
    covered = collect_covered_dates(data)
    today_str = today.strftime('%Y-%m-%d')
    if today.isoweekday() != 7 and today_str not in covered:
        return True
    return count_recent_workdays(data, today) < 3

class NotClassSchedule(ValueError):
    """The workbook does not have the class schedule layout."""


def is_class_workbook(name):
    return name.lower().endswith('.xlsx') and not re.search(
        r'зач[её]т|экзамен|сесси[яию]|консультаци', name, re.I)


def parse_workbook(file_path, file_name):
    wb = openpyxl.load_workbook(file_path, data_only=True)
    sheet = wb.active or (wb.worksheets[0] if wb.worksheets else None)
    if sheet is None:
        wb.close()
        return {
            'lastUpdated': int(datetime.datetime.now().timestamp() * 1000),
            'fileName': file_name,
            'yandexDiskUrl': PUBLIC_KEY,
            'groups': [],
            'coveredDates': [],
            'schedules': {}
        }

    groups_by_col = {}
    all_groups = []
    for c in range(1, sheet.max_column + 1):
        cell_v = sheet.cell(2, c).value
        if cell_v and '26' in str(cell_v):
            g = str(cell_v).strip()
            groups_by_col[c] = g
            if g not in all_groups:
                all_groups.append(g)

    if not groups_by_col:
        wb.close()
        raise NotClassSchedule(f'No schedule group columns in {file_name}')

    metadata_columns = range(1, min(5, min(groups_by_col)))
    merged_lessons = {}
    for merged in sheet.merged_cells.ranges:
        if merged.min_col < min(groups_by_col):
            continue
        value = sheet.cell(merged.min_row, merged.min_col).value
        if not value:
            continue
        for col in groups_by_col:
            if merged.min_col <= col <= merged.max_col:
                for row in range(max(4, merged.min_row), merged.max_row + 1):
                    merged_lessons[row, col] = value

    time_pattern = re.compile(r'^(\d{1,2}[:.]\d{2})\s*[-–—]\s*(\d{1,2}[:.]\d{2})$')
    schedules = {g: {'days': {}} for g in all_groups}
    raw_rows_by_date = {}
    current_date = None
    for row in range(4, sheet.max_row + 1):
        metadata = [sheet.cell(row, col).value for col in metadata_columns]
        row_date = next((date for value in metadata if (date := parse_date(value))), None)
        if row_date:
            current_date = row_date
        if not current_date:
            continue

        time_match = next(
            (match for value in metadata if (match := time_pattern.fullmatch(str(value).strip()))),
            None,
        )
        if not time_match:
            continue
        time_str = f'{time_match[1]} – {time_match[2]}'
        cells_in_row = {}
        for col, group in groups_by_col.items():
            value = sheet.cell(row, col).value or merged_lessons.get((row, col))
            if value and str(value).strip():
                cells_in_row[group] = str(value).strip()

        raw_rows_by_date.setdefault(current_date, []).append({
            'pairNum': get_pair_num(time_str), 'timeStr': time_str, 'cellsInRow': cells_in_row
        })

    if not raw_rows_by_date:
        wb.close()
        raise ValueError(f'No dated time slots in {file_name}')

    # Empty days are explicit so a new file can cancel a group's classes.
    for group in all_groups:
        schedules[group]['days'] = {date: [] for date in raw_rows_by_date}

    for date_str, entries in raw_rows_by_date.items():
        for entry in entries:
            content_to_groups = {}
            for g, content in entry['cellsInRow'].items():
                norm = re.sub(r'[^a-zа-яё0-9]', '', content.lower())
                if not norm: continue
                if norm not in content_to_groups: content_to_groups[norm] = []
                content_to_groups[norm].append(g)

            for g, content in entry['cellsInRow'].items():
                norm = re.sub(r'[^a-zа-яё0-9]', '', content.lower())
                joint = [og for og in content_to_groups.get(norm, []) if og != g]
                clean_s, lt, rm, tch = parse_lesson_content(content)
                if date_str not in schedules[g]['days']:
                    schedules[g]['days'][date_str] = []
                schedules[g]['days'][date_str].append({
                    'pairNumber': entry['pairNum'],
                    'time': entry['timeStr'],
                    'subject': content,
                    'cleanSubject': clean_s,
                    'lessonType': lt,
                    'room': rm,
                    'teacher': tch,
                    'jointGroups': joint
                })

    wb.close()
    return {
        'lastUpdated': int(datetime.datetime.now().timestamp() * 1000),
        'fileName': file_name,
        'yandexDiskUrl': PUBLIC_KEY,
        'groups': all_groups,
        'coveredDates': sorted(raw_rows_by_date.keys()),
        'schedules': schedules
    }

def exam_cell_text(value):
    if value is None:
        return ''
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return ' '.join(str(value).split())


def parse_exam_workbook(file_path):
    import xlrd

    header_names = ('группа', 'дата', 'время', 'аудитория', 'дисциплина', 'вид мероприятия', 'преподаватель')
    modern = str(file_path).lower().endswith('.xlsx')
    if modern:
        workbook = openpyxl.load_workbook(file_path, read_only=True, data_only=True)
        sheets = ((sheet.title, sheet.values) for sheet in workbook)
        datemode = int(workbook.epoch.year == 1904)
    else:
        workbook = xlrd.open_workbook(file_path, on_demand=True)
        sheets = ((sheet.name, (sheet.row_values(i) for i in range(sheet.nrows))) for sheet in workbook.sheets())
        datemode = workbook.datemode
    by_group = {}
    try:
        for name, rows in sheets:
            columns = None
            for row, values in enumerate(rows, 1):
                if columns is None:
                    if row > 30:
                        break
                    headers = [exam_cell_text(value).casefold() for value in values]
                    if all(label in headers for label in header_names):
                        columns = [headers.index(label) for label in header_names]
                    continue
                group, date, time, room, subject, kind, teacher = [values[col] for col in columns]
                if not re.search(r"(?<!\d)26\s*/", exam_cell_text(group)):
                    continue
                try:
                    date_value = (xlrd.xldate_as_datetime(date, datemode).date().isoformat()
                                  if isinstance(date, (float, int)) else parse_date(date))
                    if isinstance(time, (datetime.time, datetime.datetime)):
                        time_value = time.strftime("%H:%M")
                    elif isinstance(time, (float, int)):
                        if not 0 <= time < 1:
                            raise ValueError('invalid time')
                        minutes = round(time * 24 * 60)
                        time_value = f'{minutes // 60:02d}:{minutes % 60:02d}'
                    else:
                        time_value = datetime.datetime.strptime(exam_cell_text(time).replace('.', ':'), '%H:%M').strftime('%H:%M')
                    if not group or not date_value or not subject:
                        raise ValueError('missing group, date or subject')
                except (TypeError, ValueError) as error:
                    raise ValueError(f'{name}, row {row}: {error}') from error

                display_subject = re.sub(r'\s+\([^()]*Д\s*№\s*\d+[^()]*\)$', '', exam_cell_text(subject), flags=re.I)
                entry = {
                    'date': date_value,
                    'time': time_value,
                    'subject': display_subject,
                    'room': exam_cell_text(room),
                    'teacher': exam_cell_text(teacher),
                    'lessonType': 'Дифференцированный зачёт' if exam_cell_text(kind).upper().startswith(('ЗД', 'ДИФ')) else 'Зачёт',
                }
                by_group.setdefault(exam_cell_text(group), []).append(entry)
    finally:
        if modern:
            workbook.close()
        else:
            workbook.release_resources()

    if not by_group:
        raise ValueError('No exam schedule rows found')
    return {
        group: sorted(exams, key=lambda exam: (exam['date'], exam['time'], exam['subject']))
        for group, exams in sorted(by_group.items())
    }


def sync_exams(items):
    import tempfile

    source = next((item for item in items if item['name'].lower().endswith(('.xls', '.xlsx'))
                   and re.search(r'зач[её]т', item['name'], re.I)
                   and re.search(r'\bочная\b', item['name'], re.I)), None)
    if not source:
        print('No full-time exam workbook found; keeping the last published exams.')
        return

    signature = f"{source['name']}|{source.get('modified') or ''}|cohort26"
    try:
        with open(EXAMS_JSON_PATH, encoding='utf-8') as existing:
            saved = json.load(existing)
            # A credit workbook must not replace a manually published exam session.
            if saved.get('manual') and saved.get('groups'):
                return
            disk_signature = saved.get('diskSourceSignature', saved.get('sourceSignature'))
            if disk_signature == signature and saved.get('groups'):
                return
    except (OSError, ValueError):
        pass

    with tempfile.TemporaryDirectory(prefix='mabiu_exams_') as temp_dir:
        workbook_path = os.path.join(temp_dir, 'exams' + os.path.splitext(source['name'])[1])
        download_file(source['file'], workbook_path)
        groups = parse_exam_workbook(workbook_path)

    temp_path = EXAMS_JSON_PATH + '.tmp'
    with open(temp_path, 'w', encoding='utf-8', newline='\n') as output:
        json.dump({'fileName': source['name'], 'sourceSignature': signature, 'groups': groups},
                  output, ensure_ascii=False, indent=2)
        output.write('\n')
    os.replace(temp_path, EXAMS_JSON_PATH)
    print(f'Exam schedule: {sum(map(len, groups.values()))} events for {len(groups)} groups.')


def main():
    import tempfile, shutil
    print('Checking Yandex.Disk for new schedule files...')
    files = fetch_yandex_disk_items(('.xlsx', '.xls'))
    try:
        sync_exams(files)
    except Exception as error:
        print(f'Exam schedule update failed; keeping existing exams: {error}', file=sys.stderr)
    items = [item for item in files if is_class_workbook(item['name'])]
    if not items:
        if os.path.isfile(DATA_SCHEDULE_JSON_PATH):
            print('::warning::No class workbook available. Keeping published classes.')
            return
        raise RuntimeError('No class workbook or saved schedule')

    today_msk = get_msk_today_date()
    cutoff_str = get_retention_cutoff(today_msk)

    # Moving an old workbook into an archive changes its modified timestamp.
    def current_month(item):
        month = item.get('path', '').strip('/').split('/')[0].lower()
        return month == MONTHS[today_msk.month - 1] or '/' not in item.get('path', '').strip('/')

    items.sort(key=current_month, reverse=True)
    latest = items[0]
    latest_name = latest['name']
    mod = latest.get('modified')
    latest_sig = f'{latest_name}|{mod or ""}'
    print(f'Latest file on Yandex.Disk: {latest_name} (modified: {mod})')

    existing_data = None
    existing_raw_pruned = False
    for existing_path in (DATA_SCHEDULE_JSON_PATH, SCHEDULE_JSON_PATH):
        if os.path.exists(existing_path):
            try:
                with open(existing_path, 'r', encoding='utf-8') as f:
                    d = json.load(f)
                    if isinstance(d, dict) and d.get('schedules') and d.get('parserVersion') == 2:
                        raw_dates = collect_covered_dates(d)
                        existing_raw_pruned = any(ds < cutoff_str for ds in raw_dates)
                        existing_data = prune_schedule_data(d, cutoff_str)
                        break
            except Exception:
                pass

    print(f'Current fileName in schedule.json: {existing_data.get("fileName") if existing_data else None}')

    if (
        existing_data
        and existing_data.get('sourceSignature') == latest_sig
        and not needs_recent_coverage(existing_data, today_msk)
    ):
        if not existing_raw_pruned and os.path.exists(SCHEDULE_JSON_PATH) and os.path.exists(DATA_SCHEDULE_JSON_PATH):
            print('Schedule is already up to date with full recent history.')
            return
        os.makedirs(os.path.dirname(SCHEDULE_JSON_PATH), exist_ok=True)
        os.makedirs(os.path.dirname(DATA_SCHEDULE_JSON_PATH), exist_ok=True)
        with open(SCHEDULE_JSON_PATH, 'w', encoding='utf-8') as f:
            json.dump(existing_data, f, ensure_ascii=False, indent=2)
        with open(DATA_SCHEDULE_JSON_PATH, 'w', encoding='utf-8') as f:
            json.dump(existing_data, f, ensure_ascii=False, indent=2)
        print(f'Pruned expired history (< {cutoff_str}); kept current schedule unchanged.')
        return

    tmpdir = tempfile.mkdtemp(prefix='mabiu_sync_')
    try:
        latest_path = os.path.join(tmpdir, 'latest.xlsx')
        for index, candidate in enumerate(items[:4]):
            name = candidate['name']
            print(f'Checking class workbook: {name}')
            download_file(candidate['file'], latest_path)
            try:
                latest_parsed = parse_workbook(latest_path, name)
            except NotClassSchedule as error:
                print(f'::warning::Skipping unrelated workbook: {error}')
                continue
            latest_name = name
            latest_sig = f"{name}|{candidate.get('modified') or ''}"
            items = items[index:]
            break
        else:
            if existing_data:
                print('::warning::No matching class workbook. Keeping published classes.')
                return
            raise RuntimeError('No valid class workbook or saved schedule')

        merged = merge_schedules(existing_data, latest_parsed, cutoff_str)

        today_str = today_msk.strftime('%Y-%m-%d')
        latest_misses_today = (today_msk.isoweekday() != 7 and today_str not in collect_covered_dates(latest_parsed))

        # If today or recent days are missing (e.g. latest xlsx starts from tomorrow),
        # backfill from recent Yandex.Disk files in chronological order so latest still overrides overlaps.
        if (needs_recent_coverage(merged, today_msk) or latest_misses_today) and len(items) > 1:
            print('Latest file lacks today or recent week; backfilling from recent Yandex.Disk files...')
            older_parsed_list = []
            for idx, it in enumerate(items[1:4], start=1):
                it_name = it.get('name', f'fallback_{idx}.xlsx')
                it_path = os.path.join(tmpdir, f'fallback_{idx}.xlsx')
                try:
                    print(f'  Downloading fallback file {it_name}...')
                    download_file(it['file'], it_path)
                    p = parse_workbook(it_path, it_name)
                    if p.get('groups'):
                        older_parsed_list.append(p)
                        rebuilt = existing_data
                        for older_p in reversed(older_parsed_list):
                            rebuilt = merge_schedules(rebuilt, older_p, cutoff_str)
                        merged = merge_schedules(rebuilt, latest_parsed, cutoff_str)
                        cur_misses_today = (today_msk.isoweekday() != 7 and today_str not in collect_covered_dates(merged))
                        if not cur_misses_today and count_recent_workdays(merged, today_msk) >= 5:
                            break
                except Exception as exc:
                    print(f'  Skipping fallback {it_name}: {exc}')

        merged['parserVersion'] = 2
        merged['fileName'] = latest_name
        merged['sourceSignature'] = latest_sig
        merged['lastUpdated'] = int(datetime.datetime.now().timestamp() * 1000)

        os.makedirs(os.path.dirname(SCHEDULE_JSON_PATH), exist_ok=True)
        os.makedirs(os.path.dirname(DATA_SCHEDULE_JSON_PATH), exist_ok=True)

        with open(SCHEDULE_JSON_PATH, 'w', encoding='utf-8') as f:
            json.dump(merged, f, ensure_ascii=False, indent=2)

        with open(DATA_SCHEDULE_JSON_PATH, 'w', encoding='utf-8') as f:
            json.dump(merged, f, ensure_ascii=False, indent=2)

        g_count = len(merged.get('groups') or [])
        c_dates = merged.get('coveredDates') or []
        print(f'Done! Updated schedule.json with {latest_name}. Groups: {g_count}, Dates retained ({cutoff_str}..): {len(c_dates)} ({c_dates[0] if c_dates else "-"} .. {c_dates[-1] if c_dates else "-"})')
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

if __name__ == '__main__':
    main()
