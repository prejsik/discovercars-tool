# Zasady dla agentów (Codex i Claude Code)

Ten plik czytają oba narzędzia; `CLAUDE.md` tylko go importuje. Repozytorium jest publiczne.

## Folder i zakres

- Jedyny folder roboczy tego repo to `discovercars-tool`. Folder `Scrapper` obok to stara kopia z sierpnia 2026 z niezapisanymi resztkami: kod rozwijaj i commituj tylko tutaj.
- RentCars jest w repo `prejsik/MMSL-Scrapper-Rentcars`. Starą kopię z czerwca 2026 usunięto stąd 26.12.2026 (zostaje w historii Git).
- Działanie i polityka cen: `README.md` i `DISCOVERCARS_README.md`. Panel zasad (Cloudflare Worker): `rules-panel/`.

## Pliki importowe DiscoverCars

- Plik XLSX do importu może mieć maksymalnie 2 900 000 bajtów (`max_import_bytes`). Portal DiscoverCars przyjął 9.12.2026 cennik 2,8 MB, więc dawny limit 1 MB był za niski. Przed przekazaniem do importu sprawdź rozmiar zapisanego pliku; liczba wierszy jest tylko wskaźnikiem, bo rozmiar zależy od danych i kompresji.
- Plik importowy zostawia każdy dzień odbioru w osobnym wierszu, jak baza (`compact_import_ranges: false`, decyzja użytkownika z 18.12.2026). Nie włączaj scalania bez jego zgody; przy przekroczeniu `max_import_bytes` zgłoś to zamiast scalać.

## Co uruchamia scalenie

- „DiscoverCars daily run” startuje z `main` codziennie rano i wieczorem: pobiera ceny, przygotowuje rekomendacje do arkusza stawek, publikuje raport na GitHub Pages i wysyła podsumowanie na Telegram. Scalona zmiana działa od najbliższego przebiegu.
- Zmiana rekomendacji, minimów, narzutów lub plików w `input/` wpływa na ceny MM Cars Rental: to wysokie ryzyko. Po zielonym CI zapytaj użytkownika przed scaleniem.
- `gh workflow run` i wdrożenie `rules-panel` (Wrangler) uruchamiaj tylko na wyraźną prośbę.
- Scalenie zmiany w `rules-panel/` albo w plikach, które panel importuje, nie wdraża panelu: po scaleniu zapytaj o wdrożenie. Procedura z serwera: `rules-panel/README.md`, sekcja „Wdrozenie z serwera OVH”.

## Testy

- Lokalnie: `npm test` (Node i Python); pełny zestaw: `npm run test:all`. Oba uruchamiają pliki równolegle (`tests/run-parallel.js`, liczba naraz: `JOBS=2`). Nowy test dopisz do `test:serial` albo `test:all:serial` w `package.json`; po kolei: `npm run test:all:serial`.
- Test z komentarzem `GOOD TEST` złapał już prawdziwy błąd: nie usuwaj go ani nie osłabiaj bez zgody użytkownika.
- Kwoty, daty i klasy, które właściciel zmienia w panelu, test czyta z ustawień albo podaje własne. Publikacja z panelu trafia prosto na `main`, więc wartość wpisana na sztywno psuje CI każdemu PR.
- Test przeglądarkowy scrapera uruchamiaj przez `withVirtualTime` (`tests/virtual-time.js`): pauzy przesuwają sztuczny zegar, więc obciążony serwer go nie psuje.
- Na GitHubie „DiscoverCars regression tests” uruchamia się dla każdego PR.
- `npm run test:ui` w `rules-panel` wymaga dwóch serwerów: `vite` na porcie 4317 i `vite preview` na 4318 (po `npm run build`). Testy nadpisują zrzuty w `rules-panel/docs/`, więc po nich je cofnij. `pkill -f "vite preview"` w tym samym poleceniu ubija własną powłokę.
- `git fetch --depth=1` (fragment workflow uruchomiony lokalnie) spłyca pełny klon: testuj w kopii albo przywróć historię przez `git fetch --unshallow origin`.

## Publiczne repo

Wyniki (`output/`, `artifacts/`), sekrety i dane osobowe zostają poza commitami. Konfiguracja z sekretami trafia do repo tylko jako `*.example.json`.
