# DiscoverCars - scraper i kontrola cen

Narzadzie CLI w Node.js + Playwright, ktore automatycznie:

- oblicza dynamicznie zakresy dat w strefie `Europe/Warsaw`:
  - domyslnie: start najmu od jutra, a potem kazdego kolejnego dnia przez 30 dni,
  - dla kazdego startu: domyslnie wynajem na 1..10 dni, z opcja wyboru do 20 dni,
- szuka ofert na `https://www.discovercars.com/` dla lokalizacji `Warsaw`, `Krakow`, `Gdansk`, `Katowice`, `Wroclaw`, `Poznan`, `Lodz`, `Bydgoszcz`, `Torun`,
- priorytetowo wyciaga oferty z odpowiedzi sieciowych JSON/API (backend DiscoverCars),
- ma fallback do parsowania DOM, jesli payloady sieciowe nie zawieraja kompletnych danych,
- ma dodatkowy fallback awaryjny do stabilnego flow Playwright (legacy scraper), jesli direct API flow nie zwroci ofert,
- ma automatyczny fallback per scenariusz: jesli strategia direct nie zwroci kompletu ofert, brakujace lokalizacje sa dociagane przez stabilny legacy fallback,
- ma checkpoint resume (`output/state.json`) - po przerwaniu wznawia od brakujacych scenariuszy,
- ma automatyczny dobor wydajnosci (`scenario-concurrency`, `location-concurrency`, `timeout`) na podstawie skali uruchomienia,
- ma przelaczalne profile szybkosci: `safe`, `fast`, `turbo`,
- zwraca najtansza oferte per lokalizacja oraz najtansza oferte ogolem.
- zwraca top 3 najtansze firmy per lokalizacja.
- pokazuje cene dla firmy `MM Cars Rental` per lokalizacja (jesli wystepuje).
- pokazuje ocene firmy przy nazwie firmy, np. `MM Cars Rental (8.8)`, jesli DiscoverCars zwroci rating.
- obsluguje wiele opcji dat: domyslny tryb rolling i opcjonalny tryb weekday (czwartek/piatek).
- w trybie konsolowym pokazuje jedna krotka tabele na scenariusz (Top1/Top2/Top3 + `MM Cars Rental`).

## Kolejnosc rekomendacji cenowych

Produkcyjna polityka `recommendedFallbackToMinimum` stosuje kolejno:

1. Top1 cenowo wsrod automatow, jezeli pozwala na to minimum po uwzglednieniu stalego narzutu i parytetu klas.
2. Gdy Top1 cenowo jest nieosiagalne: odczyt pierwszej rzeczywistej oferty w sortowaniu `Recommended` (Najpopularniejsze), nadal wsrod automatow. Jezeli jest to MM Cars Rental (takze z innego punktu MM), cena bazowa zostaje bez zmian.
3. Gdy pierwsza jest inna firma: obowiazujace minimum dla daty, lokalizacji i klasy. Nie jest to gwarancja Top1 ani Top3.

Brak poprawnego odczytu Najpopularniejsze blokuje zmiane rynkowa, zamiast oznaczac brak Top1. Gdy lista po zmianie sortowania z ceny na Najpopularniejsze wyglada tak samo (MM bywa pierwsze w obu), odczyt powtarza sie raz w czystej sesji przegladarki, ktora otwiera sie od razu w Najpopularniejsze. Wstepny kandydat minimum (`popularity_pending`) wymaga niezaleznej weryfikacji DOM przed eksportem. Chronione daty, wykluczenia klas i obowiazkowe wyzsze minima pozostaja nadrzedne. Wspolna komorka przedzialu duration pozostaje bez zmian, jezeli ktorykolwiek objety scenariusz wymaga zachowania ceny.

Jeżeli niepełny odczyt strony dla Top1 pomija tańszego konkurenta widocznego w pierwszym odczycie API, scraper podejmuje jedną próbę odczytu całej listy dla tego samego scenariusza. Gdy rozbieżność pozostaje bez pełnego potwierdzenia, Excel wstrzymuje zmianę rynkową w całym przedziale długości najmu, jeśli choć jedna stawka po uwzględnieniu klas wzrosłaby o co najmniej 40 PLN/dobę względem bazy. Powód jest widoczny w arkuszu `Validation`. Obowiązkowe minima działają niezależnie.

## Struktura projektu

- `package.json`
- `src/index.js`
- `src/dateUtils.js`
- `src/discoverCars.js`
- `src/extractors.js`
- `src/formatters.js`

## Wymagania

- Node.js 18+ (testowane na Node 22)
- zainstalowany Chromium dla Playwright

## Instalacja

```powershell
cd C:\Users\barte\OneDrive\Codex
npm install
npx playwright install chromium
```

## Uruchomienie

Podstawowe uruchomienie (rolling, jutro + 30 dni, domyslnie 1..10 dni):

```powershell
node src/index.js
```

## Automatyczne uruchamianie w GitHub Actions

Workflow znajduje sie w `.github/workflows/discovercars-daily.yml`.

Przed zbieraniem cen `tools/validate_excel_inputs.py` sprawdza aktualne reguly
z panelu z pelnym rejestrem lokalizacji oraz zgodnosc bazy z manifestem.
Testy przykladowych cennikow korzystaja z osobnych, stalych danych testowych,
aby poprawna zmiana w panelu nie zmieniala oczekiwanych wynikow tych testow.
Nieprawidlowe reguly produkcyjne nadal blokuja rozpoczecie scrapowania.

Jak dziala:

- docelowy start Cloudflare to `09:37` dla dnia (20 dni) oraz `18:07` dla nocy (45 dni), zawsze `Europe/Warsaw`. Noc ma date raportu nastepnego dnia lokalnego; dzien ma date biezaca. Zapasowe triggery GitHub to `09:42`/`10:02` i `18:12`/`18:32`; bramka odrzuca nieaktywny wariant UTC lato/zima dla obu slotow. GitHub cron nie gwarantuje dokladnej godziny rozpoczecia ani zakonczenia,
- bramka oddzielnie pilnuje daty i slotu dzien/noc; pomija duplikat, gdy jakikolwiek run tego slotu ma artefakt claim (aktywny, `queued` podczas fal weryfikacji albo zakonczony, takze nieudany) lub dowod opublikowania. Zapasowy cron startuje wiec tylko wtedy, gdy slot w ogole nie wystartowal, nawet jesli GitHub opozni go o wiele godzin,
- zbieranie jest podzielone na dwa niezalezne runnery, lacznie do osmiu aktywnych stron; wyniki sa scalane do jednego raportu. Checkpoint pozwala wznowic swieze, zgodne fragmenty tego samego runa,
- `final-pricing-recommendations.json` pochodzi bezposrednio z aktualnego pelnego runa,
- ma tez reczny przycisk `Run workflow`, zeby przetestowac dzialanie bez czekania do porannego harmonogramu,
- push uruchamia osobne testy regresyjne bez scrapowania strony, publikacji raportow ani wysylki Telegrama,
- wynik zapisuje jako artifact GitHub Actions: `report.html`, `results-latest.json`, `pricing-recommendations.json`, `final-pricing-recommendations.json`, `rates-import-ready.xlsx`, `rates-updated.xlsx`, `excel-rate-update-summary.json`, `mm-rate-sanity-check.json`, `scrape-quality.json`, `quality-alerts.json`, `run-manifest.json`, `run-log.txt`, opcjonalnie `state.json`,
- publikuje GitHub Pages z linkami dla pelnego raportu i najnowszego Excela; test po pushu nie powinien nadpisywac glownego pelnego raportu.

Domyslny zakres w chmurze:

- `locations`: wszystkie 34 punkty z `locations.config.json`, w tym wszystkie skonfigurowane oddzialy miejskie i lotniska,
- `rolling_days`: `45` dla nocy, `20` dla runa dziennego
- `durations`: `2,3,4,5,7,8,11,14` (od 21.12.2026, zgoda dyrektora operacyjnego; wczesniej 2-14). Kolumna Excela bierze najnizsza cene konkurencji z calego przedzialu, wiec 6, 9, 10, 12 i 13 dni prawie nic nie wnosza; pomiar z 20.12.2026: dla odbiorow od 2.01 stawka rozni sie o ponad 1 zl w 0,4-1,7% przypadkow, o ponad 5 zl w 0%. Noc skraca sie z ok. 5 h do ok. 3 h.
- `speed_mode`: `fast`

Wspolny kontrakt harmonogramu (`src/discovercarsScheduleConfig.js`, czysty CommonJS bez importow Node, do bundlowania takze w Workerze/przegladarce):

- `warsawParts(now)` zwraca `{date, hour, minute}` w `Europe/Warsaw`, a `nextDate(date)` nastepna date kalendarzowa `YYYY-MM-DD`.
- `dueSchedule(now, windowMinutes = 25)` zwraca `null` poza oknem albo `{slot, reportDate, key, rollingDays}`. Okno liczone po minutach obejmuje oba konce: `09:37`..`10:02` oraz `18:07`..`18:32`. Klucz ma format `day-YYYY-MM-DD` lub `night-YYYY-MM-DD` i musi byc wspolny dla Cloudflare, GitHub i watchdogu.
- `resolveCronSchedule(cron, createdAt)` odtwarza ostatni nominalny trigger UTC przed utworzeniem runa (takze po opoznieniu przez polnoc), zwraca ten sam kontekst albo `null` dla nieaktywnego wariantu DST; nieznany cron jest bledem. Bramka root nadal odrzuca nieaktualne daty i sprawdza artefakty claim/published zamiast samego statusu success.

Jak przetestowac recznie:

1. Wejdz w repozytorium na GitHub.
2. Otworz zakladke `Actions`.
3. Wybierz workflow `DiscoverCars daily run`.
4. Kliknij `Run workflow`.
5. Zostaw domyslne parametry na pierwszy test.
6. Po zakonczeniu wejdz w zakonczony run i pobierz artifact `discovercars-results-...`.
7. Rozpakuj artifact ZIP i otworz `report.html` w przegladarce, zeby zobaczyc kolorowe tabele.

Pliki w artifact:

- `report.html` - najlepszy do ogladania wynikow, ma kolorowe tabele jak lokalna konsola,
- `results-latest.json` - dane techniczne do dalszego przetwarzania,
- `pricing-recommendations.json` - rekomendacje stawek wygenerowane bezposrednio z danego runa scrapera,
- `final-pricing-recommendations.json` - finalny zestaw rekomendacji do Excela z aktualnego runa; zapis bez wciec, dowody ze strony (`dom_repricing`) sa tylko w `decisions`, a na stronie plik jest w `latest-full` i `latest-smoke` (bez drugiej kopii w `latest-excel`),
- `rates-import-ready.xlsx` - gotowy plik importowy stawek, tylko `Sheet1`, ze wszystkimi rekomendowanymi zmianami zastosowanymi automatycznie,
- `rates-updated.xlsx` - pelny workbook kontrolny z `Sheet1`, `Changed Positions`, `Recommendations Review` i `Validation`,
- `excel-rate-update-summary.json` - podsumowanie zmian zastosowanych w workbooku,
- `mm-rate-sanity-check.json` - tylko gdy ktos recznie uruchomi `src/mmRateSanityCheck.js`; daily workflow go nie uruchamia. Sprawdza do 13 probek, porownuje ponowny odczyt MM z pelnym scraperem i weryfikuje relacje ceny strony do stawki z potwierdzonego baseline,
- `quality-alerts.json` - alerty jakosciowe uzywane w Telegramie,
- `run-manifest.json` - status `success/degraded/failure`, zakres, lokalizacje, duration i SHA kodu dla konkretnego runa,
- `run-log.txt` - surowy log z uruchomienia,
- `state.json` - checkpoint, jesli zostal utworzony.

GitHub Pages:

Workflow potrafi opublikowac raporty jako strone statyczna. Domyslny adres dla tego repozytorium to:

```text
https://prejsik.github.io/discovercars-tool/
```

Stale linki:

- `https://prejsik.github.io/discovercars-tool/latest-full/report.html` - ostatni pelny raport,
- `https://prejsik.github.io/discovercars-tool/latest-excel/rates-import-ready.xlsx` - najnowszy Excel gotowy do importu,
- `https://prejsik.github.io/discovercars-tool/latest-excel/rates-updated.xlsx` - pelny raport Excel z arkuszami kontrolnymi,
- `https://prejsik.github.io/discovercars-tool/latest-excel/panel-zone-rates.zip` - te same wiersze stawek podzielone na oddzialy (`rules-panel/server/zone-rates.mjs`), zeby panel zasad nie pobieral calych Exceli; plik jest opcjonalny, bez niego panel czyta Excele.

Jesli Pages nie byly jeszcze wlaczone, wejdz w `Settings` -> `Pages` i ustaw `Build and deployment` -> `Source` na `GitHub Actions`. Po kolejnym udanym pelnym runie strona glowna pokaze pelny `report.html`.

Uwaga: GitHub Pages moze nie byc dostepne dla prywatnego repozytorium na niektorych planach GitHub. Wtedy workflow pominie publikacje Pages i zostawi link do artifactu jako backup.

Telegram wysyła jedną wiadomość ze statusem i dwoma linkami, gdy import jest gotowy. **Import** prowadzi wprost do pliku XLSX na GitHub Pages, bez logowania. Pod tym adresem zawsze leży najnowszy opublikowany import, więc link ze starszej wiadomości pobierze plik z nowszego przebiegu. **Panel** prowadzi do cen i rynku. Powód zmiany stawki znajdziesz w „Stawki w Excelu” po wybraniu oddziału, klasy i długości najmu oraz kliknięciu „Dlaczego?” przy dacie.

Gdy dyrektor zmieni bazę cennika w trakcie przebiegu, plik importu powstaje na starszej bazie i zawiera jej stawki. Wiadomość nie podaje wtedy linku, tylko „Import wstrzymany”, bo import cofnąłby nowe zmiany w stawkach; następny przebieg policzy już nową bazę. Ten sam komunikat pojawia się, gdy nie da się odczytać bazy z `main`.

Publikacja na Pages kopiuje dotychczasowe pliki strony; chwilowe błędy serwera ponawia przez ok. 2 minuty, a druga próba całej publikacji startuje po 2 minutach. Pełny przebieg nie potrzebuje starego raportu `latest-smoke`: gdy nie da się go pobrać, publikuje bez niego (z ostrzeżeniem) zamiast przerywać.

Jeśli import z tego przebiegu nie trafił na Pages, wiadomość podaje paczkę ZIP z GitHuba (wymaga zalogowania, dostępna przez 14 dni), a panel otwiera diagnostykę przebiegu. Uzasadnienia w widoku cen dotyczą opublikowanych danych. Przy blokadzie jakości lub braku dostępnego importu wiadomość podaje powód. Arkusz rekomendacji jest nadal tworzony jako źródło uzasadnień w panelu.

Status `failure` blokuje publikacje nowego Excela. Raport diagnostyczny i artefakty sa nadal publikowane, jesli ich wygenerowanie bylo mozliwe, a bramka jakosci oznacza run jako nieudany. Zapasowy cron nie powtarza takiego slotu; publikacje mozna ponowic w GitHub Actions przyciskiem `Re-run failed jobs`, bez ponownego scrapowania.

1. W Telegramie otworz `@BotFather`.
2. Utworz bota komenda `/newbot` i skopiuj token.
3. Napisz dowolna wiadomosc do nowego bota, np. `/start`.
4. Otworz w przegladarce:

```text
https://api.telegram.org/bot<TWOJ_TOKEN>/getUpdates
```

5. W odpowiedzi znajdz `message.chat.id` i skopiuj jego wartosc.
6. W repozytorium GitHub wejdz w `Settings` -> `Secrets and variables` -> `Actions`.
7. Dodaj sekrety:
   - `TELEGRAM_BOT_TOKEN` - token z `@BotFather`
   - `TELEGRAM_CHAT_ID` - wartosc `message.chat.id`

Jesli sekrety nie sa ustawione, workflow nie przerwie scrapera, tylko pominie powiadomienie Telegram.

Lokalne wygenerowanie HTML z JSON:

```powershell
node src/reportHtml.js output/results-latest.json output/report.html
```

Potem otworz plik `output/report.html` w przegladarce.

Tryb z widoczna przegladarka (headful):

```powershell
node src/index.js --headful
```

Tylko JSON (bez tabeli i podsumowania):

```powershell
node src/index.js --json
```

Zapis do pliku `results.json`:

```powershell
node src/index.js --save
```

Zapis do wlasnej sciezki:

```powershell
node src/index.js --save=output/results.json
```

Wlasna lista lokalizacji:

```powershell
node src/index.js --locations=Warsaw,Krakow
```

Przyklad rolling z jawna konfiguracja:

```powershell
node src/index.js --scenario-mode=rolling --rolling-days=30 --durations=1,2,3,4,5,6,7,8,9,10
```

Tryb weekday (kompatybilny ze starym sposobem):

```powershell
node src/index.js --scenario-mode=weekday --start-day=both --durations=2,3
```

Tryb z konkretnymi datami startu (multi start-date):

```powershell
node src/index.js --start-dates=2026-05-01,2026-05-03,2026-05-10 --durations=2,3
```

Skrot weekday do wszystkich opcji dat:

```powershell
node src/index.js --all-date-options
```

Tylko krotkie tabele + okres (bez logow technicznych, domyslnie):

```powershell
node src/index.js
```

Logi diagnostyczne (wolniejsze i bardziej gadatliwe):

```powershell
node src/index.js --verbose --strategy=hybrid
```

Szybszy profil do testow wydajnosci:

```powershell
node src/index.js --speed-mode=fast
```

Powrot do poprzedniego stabilnego profilu:

```powershell
node src/index.js --speed-mode=safe
```

Tryb bardzo agresywny, tylko do porownania:

```powershell
node src/index.js --speed-mode=turbo
```

API-first scraper (domyslnie wlaczony):

```powershell
node src/index.js --api-first
```

Ten tryb pobiera oferty bezposrednio z backendu DiscoverCars (`/api/v2/search/...`) i parsuje tylko `data.offers[]`, dzieki czemu ignoruje techniczne ceny z filtrow. Oferty `DiscoverCars choice` (anonimowe oferty wybrane przez DiscoverCars) liczy jak konkurenta, tak samo jak kontrola DOM, ktora rozpoznaje je po logo Choice zamiast logo dostawcy. Filtr skrzyni automatycznej korzysta z pola `vehicle.specifications.isAutomaticTransmission` oraz SIPP. DOM/Playwright zostaje jako fallback dla pustych/slabych wynikow i jako kontrolna probka sanity.

Sterowanie kontrola DOM:

```powershell
node src/index.js --api-dom-sanity-rate=0.05
node src/index.js --api-dom-sanity-rate=0
```

Codzienny workflow zapisuje checkpoint po scraperze i przygotowaniu rekomendacji, a weryfikacje DOM oraz publikacje wykonuje w osobnym jobie z nowym limitem 6 godzin. Rekomendacje do sprawdzenia sa dzielone wedlug pary data-dlugosc najmu na cztery rownolegle shardy i scalane przed utworzeniem Excela. Kazdy shard ma limit 150 minut; brakujace, zduplikowane lub niesprawdzone wyniki sa ustawiane jako `hold` i nie trafiaja do importu.

Przed weryfikacja powstaje `recommendation-workload.json` z liczba rekomendacji, liczba grup DOM, szacowanym czasem i wykorzystaniem budzetu. Prognoza korzysta z czasu poprzedniego pelnego runu. Po scaleniu DOM pelny run porownuje finalna liczbe aktywnych rekomendacji z poprzednim pelnym runem; wzrost o ponad 100% uruchamia osobny alert Telegram.

Awaryjny powrot do starego flow DOM:

```powershell
node src/index.js --no-api-first
```

Checkpoint resume (domyslnie wlaczone):

```powershell
node src/index.js --resume
```

Uruchomienie bez resume:

```powershell
node src/index.js --no-resume
```

Reset checkpointu:

```powershell
node src/index.js --reset-state
```

## Udostepnienie narzedzia innej osobie

Najprostsza opcja (Windows, bez budowy exe):

1. Spakuj caly folder projektu (`Codex`) do `.zip` i przeslij.
2. Odbiorca rozpakowuje i uruchamia:

```powershell
cd <sciezka_do_rozpakowanego_projektu>
.\install.ps1
.\run-tables.ps1
```

Rekomendacja praktyczna: ustaw domyslnie `--strategy=legacy-batch` (szybciej i stabilniej), a `--strategy=hybrid` tylko do debugu.

W launcherze `start.bat` osoba wybiera tez `Speed mode`:

- `fast` - domyslny test szybszego dzialania,
- `safe` - powrot do poprzedniego stabilnego zachowania,
- `turbo` - najmocniejsze przyspieszenie, ale wieksze ryzyko braku wynikow przy wolnej stronie.

Rollback lokalny po zmianach wydajnosci:

- backup poprzedniej wersji jest w `backups\before-speed-changes-20260503-152352.zip`,
- aby wrocic do starej wersji, rozpakuj ten ZIP do folderu projektu i nadpisz pliki.

## Wydajnosc

Domyslnie CLI dziala w stabilnym profilu `safe`, czyli zachowuje poprzednie sprawdzone timingi.
Launcher `start.bat` domyslnie proponuje `fast`, aby latwo porownac szybsze dzialanie bez wpisywania komend.

Profile:

- `safe` - poprzedni stabilny profil, najlepszy do rollbacku funkcjonalnego,
- `fast` - blokuje obrazki/fonty/media, pomija niepotrzebne wejscie na homepage przed direct search, skroca wait'y i zwieksza rownoleglosc,
- `turbo` - jeszcze krotsze wait'y i wieksza rownoleglosc, do testow na szybkim laczu/komputerze.

Auto-tuning:

- `scenario-concurrency` dobierane automatycznie do liczby scenariuszy i CPU,
- `location-concurrency` dobierane automatycznie do skali uruchomienia,
- `timeout` dobierany automatycznie do ciezkosci batcha.
- w trybach `fast`/`turbo` `max-pages` ogranicza liczbe jednoczesnych stron przegladarki, zeby komputer nie zostal zapchany.
- runner chunkowy dodatkowo pilnuje jednego globalnego budzetu przez `--max-active-pages` i automatycznie obniza zagniezdzona rownoleglosc, gdy ich iloczyn przekroczylby limit.

Wymuszenie wartosci recznie:

```powershell
node src/index.js --scenario-concurrency=3 --location-concurrency=2 --timeout=50000
```

Powrot do trybu automatycznego:

```powershell
node src/index.js --scenario-concurrency=auto --location-concurrency=auto --timeout=auto
```

Ograniczenie liczby aktywnych stron Playwright:

```powershell
node src/index.js --speed-mode=fast --max-pages=6
```

Dlaczego teraz jest szybciej:

- jedna instancja Chromium jest wspoldzielona w ramach procesu/chunka, a kazda lokalizacja nadal dostaje swiezy, izolowany kontekst,
- w trybie `fast`/`turbo` brak wejscia na homepage przed direct search,
- w trybie `fast`/`turbo` blokada obrazkow, fontow i mediow,
- adres Galerii Krakowskiej korzysta bezposrednio z geo-search API strony zamiast powtarzac pelny formularz w przegladarce,
- odpowiedzi API z okresem innym niz zadany sa odrzucane zamiast trafiac do raportu,
- zapytania API maja osobny limit `20 s`, po ktorym nadal dzialaja retry i fallback przegladarkowy,
- gotowy wynik DOM jest wykrywany zdarzeniowo; poprzednie pelne czekanie pozostaje automatycznym fallbackiem,
- po przerwanym lub zdegradowanym chunku checkpoint zachowuje sukcesy i ponawiane sa tylko scenariusze z bledem,
- brak logow debugowych w standardowym uruchomieniu.

Aby przyspieszyc jeszcze bardziej:

- uzywaj mniejszej listy miast przez `--locations=`,
- uruchamiaj mniejszy zakres dat, np. `--rolling-days=7`,
- uruchamiaj mniej czasow trwania, np. `--durations=2,3,4`,
- nie wlaczaj `--verbose`, jesli nie diagnozujesz problemu.
- zwieksz rownolegle scenariusze: `--scenario-concurrency=2` (lub `3`),
- zwieksz rownolegle miasta per scenariusz: `--location-concurrency=2` (lub `3`),
- ogranicz direct-flow probe: `--direct-candidate-limit=2 --direct-offers-wait=6000`.

Przyklad szybki (z zachowaniem tych samych tabel):

```powershell
node src/index.js --scenario-mode=rolling --rolling-days=30 --durations=1,2,3,4,5,6,7,8,9,10 --locations=Warsaw,Krakow,Gdansk,Katowice,Wroclaw,Poznan,Lodz,Bydgoszcz,Torun --strategy=legacy-batch --retries=1 --scenario-concurrency=auto --location-concurrency=auto --timeout=auto --direct-candidate-limit=2 --direct-offers-wait=6000
```

Ten sam zakres w szybkim profilu:

```powershell
node src/index.js --scenario-mode=rolling --rolling-days=30 --durations=1,2,3,4,5,6,7,8,9,10 --locations=Warsaw,Krakow,Gdansk,Katowice,Wroclaw,Poznan,Lodz,Bydgoszcz,Torun --strategy=legacy-batch --speed-mode=fast
```

Duzy manualny zakres, np. caly miesiac, najlepiej uruchamiac chunkami tygodniowymi. Kazdy chunk ma osobny checkpoint, a na koncu wyniki sa scalane do jednego standardowego `results-latest.json`, ktory dalej zasila raport, rekomendacje i Excel:

```powershell
npm run discovercars:chunked -- --month=2026-07 --durations=2,3,4,5,6,7,8,9,10,11,12,13,14 --output-dir=output\manual-july-2026-automatic --workbook="C:\path\to\rates.xlsx" --python="C:\path\to\python.exe"
```

Domyslnie runner dzieli daty co `7` dni, uruchamia maksymalnie `2` chunki rownolegle, uzywa wszystkich 34 lokalizacji daily workflow, `legacy-batch`, `fast`, `retries=0`, `scenario-concurrency=2`, `location-concurrency=3` i globalnego limitu `max-active-pages=8`. Przy takim ukladzie efektywna rownoleglosc lokalizacji jest bezpiecznie obnizana do `2` (`2 x 2 x 2 = 8`). Po scaleniu runner zapisuje `report.html`, `pricing-recommendations.json`, `final-pricing-recommendations.json`, a jesli podano `--workbook`, takze `rates-updated.xlsx` oraz `rates-import-ready.xlsx`.

Daily workflow uzywa tego samego runnera z `--rolling-days`, `--chunk-days=7` i `--skip-postprocess`, zeby scraper tylko zebral i scalil `output/results-latest.json`; dalsze kroki workflow generuja standardowy raport, rekomendacje, weryfikacje DOM i Excel.

## Co zwraca skrypt

1. Tabele w konsoli (`console.table`) z wynikami sukcesow.
2. JSON na stdout z polami:
   - `results` (posortowane rosnaco po `total_price`)
   - `errors` (blad per lokalizacja, jesli wystapi)
   - `cheapest_by_location`
   - `cheapest_overall`
   - `top_3_by_location`
   - `mm_cars_rental_by_location`
   - `top_3_plus_mm_by_location`
   - przy wielu scenariuszach: `scenarios` (lista wynikow per scenariusz dat)
   - dane zakresu dat (`pickup_date`, `dropoff_date`, `rental_days`, `time_zone`)
3. Opcjonalny zapis JSON do pliku przez `--save`.

## Rekomendacje cenowe i aktualizacja Excela

Po daily run workflow generuje dodatkowo:

- `pricing-recommendations.json` - rekomendacje zmian stawek MM Cars Rental per lokalizacja, data i duration.

Lokalnie mozna wygenerowac rekomendacje z ostatniego wyniku:

```powershell
node src/pricingRecommendations.js output/results-latest.json output/pricing-recommendations.json --config=pricing-rules.config.example.json
```

Updater Excela bierze rekomendacje, mapuje lokalizacje na strefy z pliku stawek i zapisuje nowy workbook z kolorami. Daily workflow robi to automatycznie na bazie `input/mm-cars-rental-rates-inclusive-fp.xlsx` i publikuje dwa pliki: `rates-import-ready.xlsx` jako plik gotowy do importu z samym `Sheet1` oraz `rates-updated.xlsx` jako pelny raport kontrolny. W trybie `pickup_date_expansion.mode: "source_ranges"` oba Excele pomijaja zakonczone zakresy odbioru i przycinaja trwajace zakresy do dzisiejszej daty w strefie Europe/Warsaw. Miniony Booking start date (`columns.booking_start_date`) przesuwa sie na te sama date. Zachowuja wszystkie przyszle zakresy z bazy, bez limitu 100 dni. Zakresy sa dzielone tylko dla dat obecnych w rekomendacjach scrapera oraz na granicach obowiazkowych minimow i ochrony dat; pozostale zakresy pozostaja zwarte. Strefy z `fixed_import_zones` zachowuja stawki i przedzialy z bazy bez automatycznych korekt i dzielenia na granicach regul. Odcinanie minionych dat odbioru dotyczy takze tych stref. Zmiany rynkowe dotycza wylacznie dat obecnych w rekomendacjach scrapera. Harmonogram scrapera pozostaje bez zmian: 45 dni dla runa nocnego i 20 dni dla dziennego. Oba Excele zachowuja te same zakresy dat odbioru, rozne grupy i strefy, pozycje bez zmian oraz formatowanie wierszy 1-4 w `Sheet1`; dodatkowy arkusz `Changed Positions` pokazuje tylko zmienione pozycje w pelnym raporcie. Limit liczby wierszy jest wylaczony (`max_import_rows: null`); nie skracamy zakresow ani nie pomijamy klas/stref z powodu dawnego limitu 28000. Opcjonalna dodatnia wartosc tej konfiguracji ponownie wlacza limit i blokuje zapis obu plikow przy jego przekroczeniu. Na polecenie uzytkownika z 18.12.2026 `rates-import-ready.xlsx` nie scala dni (`compact_import_ranges: false`): kazdy dzien odbioru zostaje osobnym wierszem, tak jak w bazie i w `rates-updated.xlsx` (np. 18.12.2026: 54 044 wiersze, 2,31 MB). Ustawienie `true` ponownie wlacza scalanie wierszy tej samej klasy i strefy, ktore roznia sie tylko sasiednimi datami odbioru przy identycznych stawkach; Booking end date przesuwa sie wtedy razem z koncem zakresu. `max_import_bytes: 2900000` blokuje publikacje pliku importowego, jesli zapisany XLSX przekracza 2,9 MB.

Status bazy `user_approved_rate_correction` dokumentuje reczna korekte zatwierdzona przez uzytkownika: zapisuje SHA256 zrodla oraz tabele `rate_corrections` z klasa, zakresem Pickup start date i stawka dobowa we wszystkich przedzialach. Zrodlo moze miec status `user_supplied`; nie jest to potwierdzenie importu. Taka baza pozwala generowac rekomendacje, ale nie kalibrowac narzutu. Tabela dokumentuje wykonana korekte pliku, nie wprowadza nowej stalej reguly scrapera.
Status `user_approved_baseline` oznacza nowy plik bazowy wskazany i zatwierdzony przez uzytkownika. Manifest zapisuje SHA256, nazwe zalacznika i zgode; ewentualne jawnie zatwierdzone modyfikacje wierszy dokumentuje w `baseline_modifications` wraz z hashem zrodla w `source_baseline`. Pozwala generowac rekomendacje, ale bez wyraznego potwierdzenia importu nie oznacza `confirmed_imported` i nie pozwala kalibrowac narzutu.
Para `FVMD/SZLO` nie wystepuje w bazie ani w zadnym z generowanych Exceli, niezaleznie od daty i duration, takze w chronionych terminach. Wspolne `omitted_group_zones` usuwa te wiersze po kopiowaniu brakujacych stref i przed ekspansja dat; nie zmienia FVMD w innych lokalizacjach ani pozostalych klas w SZLO.
Booking date jest ignorowany przy dopasowaniu rekomendacji. Dopasowanie odbywa sie po `Pickup start date`, a duration wybiera odpowiednia kolumne `I-N`; `Pickup end date` jest ustawiany na taka sama wartosc jak `Pickup start date`, a `Booking end date` zawsze dostaje taka sama wartosc jak `Pickup end date`.
Wymaga biblioteki Python `openpyxl` (`pip install openpyxl`), jesli nie jest jeszcze zainstalowana.

Jedynym zrodlem mapowania lokalizacji scrapera jest `locations.config.json`. Strefy importowe o stalych stawkach sa wymienione w `fixed_import_zones` w konfiguracji Excela. Zawiera profile uruchomien, kanoniczna nazwe scrapera, typ punktu, kody importowe, placeID/geo tam, gdzie sa znane, aliasy starszych runow oraz relacje lustrzane typu `KRTI = KRLO`. Node, workflow i updater Excela czytaja ten sam rejestr.

Wyniki wyszukiwania punktu miejskiego obejmuja tez inne punkty MM w okolicy (np. dworzec Bydgoszcz pokazuje MM z lotniska, Krakow Centrum pokazuje MM z dworca). `discovercars.mm_station` wskazuje nazwe punktu DiscoverCars, ktory sprzedaje strefe danej lokalizacji: tylko oferta MM z tego punktu jest cena MM, a oferty MM z innych punktow nie licza sie ani jako MM, ani jako konkurencja. Wyjatek: gdy liste `Recommended` (Najpopularniejsze) otwiera MM z dowolnego punktu, cena bazowa zostaje bez zmian, bo klient i tak rezerwuje w MM. Nazwe punktu podaje API (`location.name`) i karta wyniku („Meet & Greet — Krakow Centrum”). Karta MM bez rozpoznanego punktu nie jest uznawana za oferte MM tej lokalizacji. Lotniska pokazuja tylko jeden punkt, wiec nie maja `mm_station`. Przypisanie punktow do stref sprawdzono 18.12.2026 na ksztalcie stawek bazy (dla Galerii np. 4.01.2027, 3 dni: KRDW 43,77 zl/dzien, na stronie dworzec 42,3; KRGA 130, na stronie Krakow Centrum 114,3). Warszawe sprawdzono 20.12.2026 tak samo: Centralna sprzedaje stawki WA1, centrum („Downtown”) WA2, a Zachodnia WSTW (po 18 z 18 odczytow zgodnych do 2,5 zl). Wczesniej narzedzie liczylo WA1 z rynku Zachodniej, a WA2 z rynku Centralnej. Wlasna oferta bywa przez to dopiero na 7.-8. stronie listy, dlatego weryfikacja DOM ma limit 55 s i 32 przejsc na lokalizacje.

| Kod importu | Lokalizacja w scraperze | Uwagi |
|---|---|---|
| BYLO | Bydgoszcz Airport (BZG) | placeID 5827 |
| GD1 | Gdansk Downtown | placeID 3451; MM nie ma tu punktu na DiscoverCars (jedyny punkt miejski MM to dworzec = GDT), wiec brak rekomendacji |
| GDLO | Gdansk Airport (GDN) | placeID 2106 |
| KA1 | Katowice Downtown | placeID 4145; punkt MM „Katowice Centrum” |
| KALO | Katowice Airport (KTW) | placeID 4144 |
| KRDW | Krakow Train Station | placeID 8504; punkt MM „Kraków Train Station” |
| KRGA | Galeria Krakowska Shopping Mall | placeID 360234 („Krakow Centrum”); punkt MM „Krakow Centrum”. Dawne wyszukiwanie geo przy Pawiej 5 pokazywalo glownie oferty z lotniska |
| KRLO | Krakow Airport (KRK) | placeID 4146 |
| KRTI | Krakow Airport (KRK) | uzywa tych samych stawek co KRLO |
| LO1 | Lodz Downtown | placeID 3446 |
| LOLO | Lodz Lublinek Airport (LCJ) | placeID 1942 |
| LU1 | Lubin Downtown | placeID 7306 |
| OL1 | Olsztyn Downtown | placeID 5856 |
| OP1 | Opole Downtown | placeID 6089 |
| PO1 | Poznan Downtown | placeID 3449; punkt MM „Poznan Centrum” |
| POLO | Poznan Airport (POZ) | placeID 1663 |
| TO1 | Torun Downtown | placeID 5829 |
| WA1 | Warsaw Train Station | placeID 8305; punkt MM „Warsaw Train Station” (Warszawa Centralna) |
| WA2 | Warsaw Downtown | placeID 3447; punkt MM „Downtown” (centrum) |
| WALO | Warsaw Chopin Airport (WAW) | placeID 1664 |
| WR1 | Wroclaw Downtown | placeID 3459 |
| WR2 | Wroclaw Train Station | placeID 8507; MM ma we Wroclawiu jeden punkt miejski („Downtown”, Pilsudskiego 105), ten sam co WR1 |
| WRLO | Wroclaw Airport (WRO) | placeID 2103 |
| BYT | Bydgoszcz Train Station | placeID 355148; punkt MM „Bydgoszcz Train Station” |
| GDT | Gdansk Railway Station | placeID 8502; punkt MM „Gdansk Railway Station” |
| SZLO | Szczecin Goleniow Airport (SZZ) | placeID 1943 |
| SZO1 | Szczecin Downtown | placeID 3445; punkt MM „Szczecin Gumience” |
| SZ1 | Szczecin Train Station | placeID 355153; punkt MM „Szczecin Train Station” |
| LDT | Lodz Kaliska Train Station | placeID 355197; punkt MM „Lodz Kaliska Train Station” |
| OLT | Olsztyn Train Station | placeID 355152; punkt MM „Olsztyn Train Station” |
| OPT | Opole Train Station | placeID 355133; punkt MM „Opole Train Station” |
| POT | Poznan Train Station | placeID 8506; punkt MM „Poznan Train Station” |
| KTT | Katowice Train Station | placeID 8503; punkt MM „Katowice Train Station” |
| WSTW | Warsaw West Railway Station | placeID 356108; punkt MM „Warsaw West Train Station” |
| WWTE | Warsaw East Railway Station | placeID 360523; punkt MM „Warsaw East Railway Station” |

Jesli w bazie nie ma WR2, generator kopiuje wszystkie jego wiersze i stawki z WR1 (`zone_seeds`). Istniejace WR2 pozostaje bez zmian podczas tego kopiowania. Rekomendacje dworca zmieniaja tylko WR2 na podstawie jego wlasnego scrapera i standardowych zasad klas, dat i duration. WR2 ma wlasny wpis narzutu, rowny WR1 (ten sam punkt MM), bez automatycznej kalibracji. Limit miejskiej stawki wzgledem lotniska odnosi WR2 do WRLO. Potwierdzona baza nie jest automatycznie podmieniana po wygenerowaniu Excela.

Szczecin ma trzy odrebne punkty w codziennym scraperze: `Szczecin Goleniow Airport (SZZ)` (ID `1943`, Excel `SZLO`), `Szczecin Downtown` (ID `3445`, Excel `SZO1`, litera O) oraz `Szczecin Train Station` (ID `355153`, Excel `SZ1`). Nie korzystamy z wynikow dla `Szczecin (all locations)` ani innego punktu jako zamiennika. ID potwierdzono w autocomplete DiscoverCars 03.10.2026.

Na wyrazne polecenie uzytkownika baza zostala rozszerzona o `SZLO`, `SZO1` i `SZ1`, po 900 wierszy skopiowanych z `LOLO`. Zrodlo wybrano po porownaniu sredniej szesciu przedzialow dobowych dla klas CDMV/CGAV/CWAV/CWMR/EDAV/EDMV w potwierdzonej bazie z 02.10.2026: LOLO ma najwyzsza srednia 134,48 PLN/dobe. Kopiowane sa wszystkie klasy i wiersze LOLO, takze ukryte/filtrowane; dotychczasowe wiersze, stawki i naglowki pozostaja bez zmian. Rozszerzona baza zawiera 24 831 wierszy wraz z naglowkami. Manifest rozroznia potwierdzony plik zrodlowy od zatwierdzonych stawek poczatkowych nowych stref, ktorych wgranie do brokera nie zostalo jeszcze potwierdzone. Generator uzupelnia brakujace strefy tylko raz; rekomendacje kazdego punktu korzystaja z jego wlasnego scrapera, nie ze stalego kopiowania cen LOLO. Limit miejski 130% odnosi `SZO1` i `SZ1` do `SZLO`.

Trzy punkty Szczecina maja od 20.12.2026 wlasny zmierzony narzut (wczesniej zastepczy z Katowice Downtown).

Bezterminowy wyjatek dla `SZLO`: minimalne stawki dobowe w Excelu wynosza 300 PLN (1-1), 150 PLN (2-2), 130 PLN (3-4), 110 PLN (5-7), 90 PLN (8-20) i 90 PLN (21-35). Jedynym zrodlem tej tabeli jest `pricing.mandatoryZoneFloorsPlnDay` w konfiguracji zasad. Minima maja pierwszenstwo przed zwyklymi floorami i priorytetem Top1, ale nie przed ochrona dat. Korekta podnosi kazda stawke SZLO ponizej minimum, we wszystkich klasach, takze wykluczonych, bez ceny ze scrapera i poza jego zakresem. Chronione Pickup start date zawsze zachowuja stawki z bazy, nawet ponizej tych minimow. Nie obniza cen wyzszych od minimum, nie zmienia pliku bazowego ani zasad dla SZO1/SZ1 i nie dopuszcza wykluczonych klas do rekomendacji rynkowych. Korekty minimum sa osobno opisane w Changed Positions, Recommendations Review i Telegramie, bez obietnicy Top1. Zwykle rekomendacje dla SZLO nadal wymagaja poprawnych danych konkurencji, stosuja zatwierdzony narzut brokera i respektuja te minima. Validation wykrywa kazda zaplanowana zmiane w chronionych datach jako blad, ale nie blokuje zachowanych bazowych stawek SZLO ponizej minimum w tych datach.

Workbook zawiera tez arkusze kontrolne:

- `Recommendations Review` - jeden wiersz na zgrupowana rekomendacje z kolumna `Akceptacja?`, polskim statusem, uwagami kontroli i opisem decyzji.
- `Validation` - szybkie kontrole przed importem, m.in. zgodnosc dat, duplikaty, puste stawki, wykluczone grupy i brak benchmarku.

Najpierw uruchom dry-run:

```powershell
python tools/update_excel_rates.py --workbook "C:\path\to\rates.xlsx" --recommendations output/final-pricing-recommendations.json --config excel-rate-update.config.example.json --dry-run
```

Realny zapis kopii pliku i czystego pliku importowego:

```powershell
python tools/update_excel_rates.py --workbook "C:\path\to\rates.xlsx" --recommendations output/final-pricing-recommendations.json --config excel-rate-update.config.example.json --output output/rates-updated.xlsx --import-output output/rates-import-ready.xlsx
```

Standardowy plik importowy zawiera wszystkie rekomendowane zmiany, ktore przeszly reguly, floor cenowy i wykluczenia grup. Wszystkie duration nalezace do jednej kolumny Sheet1 sa najpierw scalane do jednej decyzji; wybierany jest najbardziej restrykcyjny limit z dostepnych scenariuszy. Gdy scraper nie objal wymaganego zakresu kolumny, automat nie podnosi tej stawki ponad wartosc z pliku bazowego. Wymagane duration kolumn podaje `duration_band_evidence_days` (od 21.12.2026): `5-7` wymaga 5 i 7 dni, `8-20` wymaga 8, 11 i 14 dni; pozostale duration tych kolumn nie sa scrapowane ani weryfikowane, a zmiana dotyczy calego przedzialu. Brak ktorejkolwiek wymaganej duration blokuje wszystkie zmiany tej kolumny, rowniez parytet. Ta sama lista obowiazuje regule ograniczen tylko z API (`apiOnlyConstraintRentalDays`): w kolumnie `8-20` 11 dni jest tylko ograniczeniem z API, a 8 i 14 dni wymagaja potwierdzenia na stronie. Kolumny bez wpisu korzystaja z `duration_band_evidence_max_days` (dawniej `8-20` na podstawie kompletnych scenariuszy `8-14`). Brakujace duration pozostaja widoczne w Validation. Tryb `--accepted-only` pozostaje tylko reczna opcja awaryjna, ale daily workflow go nie uzywa i nie tworzy osobnego pliku accepted-only.

Rekomendacje stosuja staly kwotowy narzut PLN/doba z `input/broker-markup-frozen.json`, zmierzony 20.12.2026 na zywych ofertach. Cena prognozowana na stronie = stawka importowa + narzut dla lokalizacji i przedzialu duration. Narzut to jedna kwota na punkt (od -4,9 do +4,6 PLN); ujemny oznacza, ze strona pokazuje mniej niz stawka z Excela. Plik steruje pakietem MM `104025` (INCLUSIVE FP, platnosc z gory, kaucja 4000 PLN) i `30999` (czesc platna przy odbiorze). Pakiet `152662` (kaucja 450 PLN) ma wlasna cene, niezalezna od tego pliku, i nie wolno go uzywac do pomiaru narzutu. Stawka importowa = cel na stronie minus ten narzut. CFAV korzysta z tej samej tabeli co CDMV; FVMD/PDAH/PDAV/SWAV maja dodatkowo 10 PLN/doba. Nie zmienia to wykluczen klas ani floor. Rekomendacje rynkowe i aktualizacje obejmuja kolumne `8-20`; od `21` dni pozostaja zablokowane, poza obowiazkowymi minimami SZLO i PDAH opisanymi ponizej. Brak pasujacej lokalizacji/przedzialu zatrzymuje obliczenia zamiast zgadywania.

Automatyczne pomiary, obserwacje i uczenie narzutu sa wylaczone (`manualOnly`). Workflow kopiuje zatwierdzona tabele do `broker-markup-calibration.json`, nie odczytuje modelu z poprzedniego raportu. Kontrole jakosci scrapera i weryfikacja cen konkurencji pozostaja aktywne. Zmiana tabeli lub ponowny audyt narzutu wymaga wyraznego polecenia uzytkownika. Wartosci sa ostroznymi zalozeniami, nie gwarancja prowizji; plik opisuje lokalizacje zastepcze (tylko GD1, bez wlasnego punktu MM) i przedzialy ekstrapolowane. Starsze rekomendacje z innym modelem sa blokowane przy scalaniu, nie przeliczane ze starych celow.

`input/baseline-manifest.json` zapisuje SHA256, status i date potwierdzenia pliku bazowego. Status `confirmed_imported` albo `verified_live` z hashem zgodnym z `input/mm-cars-rental-rates-inclusive-fp.xlsx` pozwala zmienic Sheet1. Wyjatek `user_approved_extension` wymaga wyraznej zgody uzytkownika, zapisu potwierdzonego pliku zrodlowego i dopisanych stref: pozwala generowac rekomendacje, ale nie oznacza potwierdzenia importu nowych stawek i nie pozwala kalibrowac narzutu. Analogiczny status `user_approved_floor_correction` dopuszcza zatwierdzona korekte bazowych minimow lokalizacji; manifest zapisuje potwierdzone zrodlo i historyczna tabele `floor_corrections`. Pozniejsza zatwierdzona zmiana konfiguracji minimow nie uniewaznia potwierdzenia tego samego pliku. Taki plik rowniez nie jest oznaczany jako zaimportowany ani uzywany do kalibracji. Sam status `prepared` pozostaje zablokowany. Narzut nie jest ponownie mierzony przy scraperze ani generowaniu Excela.

Kolory w Excelu:

- zielony w glownym arkuszu - cena podniesiona; im mocniejszy zielony, tym wieksza dodatnia zmiana PLN/dzien,
- czerwony w glownym arkuszu - cena obnizona; im mocniejszy czerwony, tym wieksza ujemna zmiana PLN/dzien,
- zmieniona komorka w glownym arkuszu ma krotki komentarz: poprzednia stawka, nowa stawka i zmiana w PLN,
- arkusz `Changed Positions` ma u gory legende kolorow i kopiuje tylko zmienione pozycje,
- podobne zmiany dla wielu grup sa laczone w jednym wierszu, a grupy sa wypisane razem w kolumnie `A`; identyczne kwoty w kolumnach stawek i komentarzu sa pokazywane tylko raz,
- kolumna `O` w `Changed Positions` zawiera wyjasnienie proponowanej zmiany ceny, w tym efekt typu top1/top2/top3, bez lokalizacji, daty odbioru, duration i korekty grupy; pozostale komorki w tym arkuszu nie dostaja komentarzy.
- w `Changed Positions` niebieski oznacza rekomendacje `top1_gap`: MM Cars Rental jest top1, a top2 jest drozszy o co najmniej `10 PLN/dzien`; cel jest `1 PLN` ponizej top2.
- w `Changed Positions` czerwony oznacza rekomendacje `top3_small_decrease`: obnizka mniejsza niz `10 PLN/dzien` pozwala przeskoczyc wyzej ustawionego rywala z top3 ofert; cel jest `1 PLN` ponizej tej oferty.
- w `Changed Positions` pomaranczowy oznacza rekomendacje `top1_undercut`: MM Cars Rental jest top2 i brakuje mniej niz `10 PLN/dzien`, zeby zostac top1; cel jest `1 PLN` ponizej obecnego top1.

Minima dla klas `CDMV`, `CFAV`, `CGAV`, `CWAV`, `IWMV`, `EDAV` i `EDMV` (decyzja COO z 29.12.2026): dla najmu `1-7` dni **40 PLN brutto/dobę poza lotniskami** i **22 PLN brutto/dobę na lotniskach**, a dla `8-20` dni **70 PLN brutto/dobę wszędzie**. Zrodlem jest `pricing.locationTypeFloorsPlnDay` (na lotniskach takze 8-20 dni), a 70 PLN poza lotniskami daje regula 8-20 w `pricing.mandatoryScopedFloorsPlnDay` (odbiory do 31.12.2027); rodzaj lokalizacji pochodzi z `locations.config.json`, nie z nazwy punktu. `KRTI` jest lotniskiem, a `WR2`, `SZ1` i `SZO1` sa punktami miejskimi. Te minima zastepuja dawne normalne floory 30/39/40/50 PLN w tym zakresie, takze przy priorytecie Top1. Wyzsze obowiazkowe minima SZLO i swiateczne nadal maja pierwszenstwo.

Generowanie Excela podnosi tylko stawki ponizej tych minimow, rowniez gdy brak ceny konkurencji lub floor blokuje Top1-Top3. Takie korekty nie obiecuja pozycji rankingowej i sa oznaczane jako minimum, a nie rekomendacja konkurencyjna. Nie obnizamy wyzszych cen do progu, nie zmieniamy pliku bazowego, klas wykluczonych ani przedzialu `21-35`. Chronione daty zachowuja stawki bazowe poza wczesniej zatwierdzonymi wyjatkami. Parytet grup nadal dotyczy rekomendacji rynkowych; EDMV i EDAV maja stawke bazowa +1 PLN.

`PDAH` i `FVMD` nie podlegaja rekomendacjom konkurencyjnym ani parytetowi. Bezterminowy wyjatek dla `PDAH` we wszystkich lokalizacjach: cala kolumna `21-35` dni ma minimum **170 PLN/doba** (rowniez dokladnie 21 dni). Regula `pricing.mandatoryGroupFloorsPlnDay` podnosi tylko nizsze ceny, bez wymagania danych ze scrapera i poza jego zakresem dat; nie obniza wyzszych cen, nie zmienia innych przedzialow ani pliku bazowego. Chronione Pickup start date zachowuja dotychczasowe stawki. Przy zbiegu z minimum strefowym stosujemy wyzsze z obu minimow. Korekta jest opisana jako minimum klasy w Changed Positions i Recommendations Review, sprawdzana w Validation i osobno liczona w Telegramie, bez obietnicy Top1.

Nadrzedny wyjatek swiateczny: tylko `FVMD`, we wszystkich lokalizacjach, gdzie juz wystepuje, dla Pickup start date **15.12.2026-05.01.2027 wlacznie**, ma minima dobowe: `1-1: 1000 PLN`, `2-2: 700 PLN`, `3-4: 600 PLN`, `5-7: 500 PLN`, `8-20: 500 PLN`, `21-35: 400 PLN`. Pola `start_date`, `end_date` i `override_protected_dates: true` w regule minimum klasy dopuszczaja tylko podniesienia ponizej minimum w tym okresie mimo ochrony dat. Wyzsze ceny pozostaja bez zmian. Poza tym okresem FVMD nadal jest zamrozone; inne klasy zachowuja ochrone swiateczna. Wyjatek nie przywraca trwale pominietej pary `FVMD/SZLO`, nie wymaga danych ze scrapera i nie modyfikuje pliku bazowego. Ta regula jest jedynym wyjatkiem FVMD od ponizszej ochrony dat i wykluczen.

Updater zmienia na podstawie rynku tylko klasy jawnie dopuszczone w `apply_groups`: `CDMV`, `CFAV`, `CGAV`, `CWAV`, `IWMV`, `EDAV` i `EDMV` (od 29.12.2026: doszly `CFAV` i `IWMV`, `CWMR` usunieto z cennika). `FVMD`, `SWAV`, `SDAV`, `SFAV`, `PDAH` i `PDAV` nie obejmuja rekomendacje scrapera, stale stawki, kopiowanie z innych klas, korekty grupowe ani parytet cen; wyjatkami pozostaja obowiazkowe minima SZLO oraz opisane wyzej minimum PDAH 21-35, poza chronionymi datami. Pozostale, nierozpoznane klasy pozostaja w imporcie ze stawkami bazowymi i ostrzezeniem w arkuszu `Validation`; nie blokuja aktualizacji klas dopuszczonych. `SWAV` moze byc tylko podswietlany kontrolnie ponizej `150 PLN/dzien`.

Wycofane opcje `fixed_rate_groups`, `mirrored_rate_groups` i `competitor_evidence_sheet` nie sa juz obslugiwane. Stare konfiguracje z aktywna wartoscia tych opcji sa odrzucane przed otwarciem Excela; puste wartosci pozostaja zgodne. Ceny konkurentow sa widoczne w `Recommendations Review`.

`CFAV` ma zawsze taka sama cene jak `CDMV` (decyzja COO z 29.12.2026, `baseline_rate_sources`). Przed zastosowaniem rekomendacji updater zastepuje stawki bazowe `CFAV` stawkami `CDMV` z tej samej strefy i tych samych dat, we wszystkich przedzialach duration (takze `1` i `21-35`) i dla calego cennika, wiec ceny sa rowne rowniez tam, gdzie scraper zostawia baze. Wyjatki: chronione daty oraz strefy `fixed_import_zones`. Plik bazowy pozostaje bez zmian. Wiersz `CFAV` bez odpowiednika `CDMV` zachowuje swoja stawke i daje ostrzezenie w arkuszu `Validation`.

Na koncu generowania importu updater wyrownuje relacje pozostalych grup: `CDMV`, `CFAV`, `CGAV`, `CWAV` i `IWMV` dostaja taka sama stawke bazowa, a `EDAV` i `EDMV` jednakowa stawke o `1 PLN/dzien` wyzsza. `EDAV` podlega tym samym rekomendacjom, floorom i ograniczeniom co `EDMV`, rowniez poza wyjatkiem priorytetowego top1. Wyrownanie obejmuje tylko daty i kolumny objete rekomendacjami, w tym `8-20`; kolumna `21-35` nie podlega parytetowi ani rekomendacjom rynkowym, tylko obowiazkowym minimom SZLO/PDAH. Istniejace stawki nie sa zmieniane dla pickup start date `2026-10-31`, `2026-11-01` oraz od `2026-12-15` do `2027-01-01` (daty wlacznie), we wszystkich klasach, strefach i przedzialach duration. Ochrona ma pierwszenstwo takze przed korekta minimum SZLO i PDAH; `2026-11-02` nie jest juz chroniony. Opcjonalnie `--groups=...` moze tylko zawezic rekomendacje rynkowe, rowniez przy parytecie; `--groups=all` oznacza wszystkie klasy dopuszczone w konfiguracji, nie wszystkie klasy z Excela. Obowiazkowe minima dzialaja niezaleznie od tego wyboru; okresy chronione nadal sa respektowane.

Przy aktywnej rekomendacji top1 (`top1_gap`, `force_top1_maintain` lub `force_top1_undercut`) stawka oddzialu miejskiego moze wynosic maksymalnie `130%` stawki odpowiadajacego lotniska dla tej samej daty, grupy i kolumny duration. Relacja miasto-lotnisko jest wyprowadzana z `locations.config.json`; brak wymaganej stawki lotniskowej nadal blokuje zapis. Gdy limit 130% jest nizszy od obowiazujacego minimum, pomijamy limit dla dotknietych klas (razem z powiazanymi klasami parytetu) i realizujemy rekomendacje z zachowaniem minimum, kontroli danych i ochrony dat. Pominiecie limitu jest opisane w rekomendacjach; nie jest zablokowana rekomendacja. Gdy MM juz jest Top1, limit moze tylko zatrzymac podwyzke: nie obniza stawki ponizej tej z pliku bazowego (obnizka wynika wtedy wylacznie z ceny konkurencji). Lotniska nie podlegaja limitowi miejskiemu.

Po wdrożeniu aktualnej wersji panelu oba minima lotniskowe można edytować osobno w **Zasady cenowe → Minima podstawowe**. Po publikacji nowe kwoty obowiązują od kolejnego zleconego przebiegu.

W trybie konsolowym:

- dla kazdego scenariusza dat jest wyswietlana jedna tabela,
- nad tabela jest informacja o okresie (`pickup -> dropoff`),
- ocena firmy jest pokazywana obok nazwy firmy w kolumnach `top*_company`,
- ceny w tabelach sa pokazywane jako stawki dobowe (`*_daily_rate`), liczone z `total_price / rental_days`,
- `MM Cars Rental` jest podswietlane kolorem w kolumnach `top*_company` i `mm_cars_rental_daily_rate`.
- `MM Cars Rental` ma czerwone podswietlenie, gdy jest drozsze maksymalnie o `10 PLN` na dobe od konkurenta na wyzszym miejscu.
- `MM Cars Rental` ma niebieskie podswietlenie, gdy jest w `top1`, a `top2` jest drozsze o co najmniej `5 PLN` na dobe.

Kazdy rekord sukcesu zawiera:

- `location`
- `provider_name`
- `provider_rating` (number lub `null`, jesli rating nie jest dostepny)
- `total_price` (number)
- `currency`
- `pickup_date`
- `dropoff_date`
- `rental_days`
- `car_name` (lub klasa auta, jesli tylko to bylo dostepne)
- `source_url`

## Zasady dat

Daty sa liczone dynamicznie (bez hardcode):

- strefa: `Europe/Warsaw`
- domyslnie:
  - pierwszy `pickup`: jutro o `11:00`,
  - kolejne pickupy: kazdego nastepnego dnia przez 30 dni,
  - `rental_days`: domyslnie 1..10 dla kazdego startu, opcjonalnie do 20 dni
- opcjonalnie (tryb weekday): start wg dnia tygodnia (`--scenario-mode=weekday --start-day=...`)
- `rental_days` jest liczone na podstawie roznicy dat

## Ograniczenia

- DiscoverCars to dynamiczna aplikacja webowa; selektory i payloady API moga sie zmieniac.
- Czasem oferty sa ladowane etapami lub czesciowo zaszyfrowane/minifikowane.
- Czesc cen moze zalezec od geolokalizacji, ciasteczek, A/B testow i aktualnego ruchu.
- Ustawienie waluty `PLN` i kraju rezydencji `Poland` jest realizowane "best effort" (UI moze wygladac inaczej zaleznie od wersji strony).

## Co dostroic, jesli UI sie zmieni

Najczesciej wymagajace korekty miejsca:

- mapowanie lokalizacji z autocomplete (`resolveLocationCandidates`)
- budowanie linku direct search (`buildDirectSearchUrl`)
- ekstrakcja odpowiedzi sieciowych (`tryExtractOffersFromResponse`)
- fallbacki ekstrakcji (`extractOffersFromDom`, `extractOffersFromPageScripts`)
- sygnaly gotowosci strony wynikow i cookies (`waitForResults`, `acceptCookies`)
- mapowanie pol w JSON-ach (`src/extractors.js`, stale `*_PATHS`)

Praktyczny debug:

```powershell
node src/index.js --headful --save
```

W przypadku bledu per lokalizacja skrypt zapisuje artefakty (`.png`, `.html`) w `artifacts/discovercars/`.

## Paczka Release (gotowa do wysylki)

Budowanie paczki release:

```powershell
npm run build:release
```

Po tej komendzie dostaniesz:

- folder: `release\discovercars-tool`
- ZIP: `release\discovercars-tool.zip`

To jest paczka z samymi potrzebnymi plikami + launcher (`setup.bat`, `start.bat`) dla osoby nietechnicznej.

## Wersja bez wpisywania komend (dla osoby trzeciej)

Masz gotowe 2 pliki do uruchamiania "double click":

- `setup.bat` - instalacja zaleznosci (jednorazowo),
- `start.bat` - uruchomienie narzedzia przez okno wyboru.

Jak to dziala:

1. Osoba uruchamia `setup.bat` (raz).
2. Potem uruchamia `start.bat`.
3. W oknie wybiera:
   - **dlugosci najmu**, pojedynczo albo zakresem `2-10` lub `2-20`,
   - **daty rozpoczecia najmu** jako zakres `Od-Do` albo konkretne dni,
   - **tryb dzialania** `fast`, `safe` lub `turbo`.
4. Dla konkretnych dat:
   - klikasz dni w kalendarzu albo wklejasz ich liste,
   - ponowne klikniecie tej samej daty usuwa ja z wyboru,
   - format listy to np. `2026-05-05, 2026-05-07, 2026-05-10`.
5. Po kliknieciu `Uruchom` scraper zapisuje JSON, generuje `output\report.html` i otwiera raport w przegladarce.

Uwagi:

- Lista lokalizacji pochodzi z profilu `daily` w `locations.config.json`.
- Przerwany run moze wznowic prace z `output\state.json`.
