# Panel zasad DiscoverCars

Panel dyrektora operacyjnego do przegladania, przygotowania, sprawdzenia i
zatwierdzania zasad cenowych. Daty oznaczaja pickup/start date, kwoty PLN
brutto za dobe. Panel nie importuje cen do DiscoverCars i nie promuje
wygenerowanych Exceli do pliku bazowego.

## Ceny, decyzje i kalendarz

`Ceny i rynek` ma wykres, kalendarz rynku, liste `Do sprawdzenia`, stawki
Excel i wydarzenia. Wykres i kalendarz odczytuja sam istniejacy raport,
takze gdy nie powstal nowy Excel. Filtry obejmuja lokalizacje, lotniska/miasto,
skrzynie, daty startu i kilka dlugosci najmu (od 21.12.2026: 2, 3, 4, 5, 7, 8, 11, 14 dni). Kazda dlugosc ma osobny
wykres/kalendarz; brak ceny pozostaje przerwa, a nie zerem. Jeden filtr
`Oddzial` (lista alfabetyczna z wyszukiwarka i skrotami Wszystkie / Lotniska /
Poza lotniskami) obsluguje wszystkie widoki: kilka oddzialow zaweza mape
`Przeglad rynku` i `Stawki Top1`, a jeden (akcja `tylko`) otwiera jego
szczegoly, wykres, kalendarz i Excel. Powrot z oddzialu wybranego samodzielnie
pokazuje wszystkie oddzialy; powrot z wiersza mapy zachowuje filtr. Porownanie
dotyczy MM i najtanszego innego dostawcy. Roznica za najem to roznica
PLN/dobe pomnozona przez duration. Czas odczytu konkretnej oferty nie
jest dostepny w aktualnym HTML; panel pokazuje poczatek zbierania raportu.
Przeglad zaczyna sie od jednego wiersza na punkt odbioru, dla 14 dni i
dlugosci najmu z raportu. Pokazuje unikalne daty bez MM, udzial porownywalnych sprawdzen
z MM drozszym o ponad 10 PLN/dobe oraz osobno braki danych. Mianownik udzialu
obejmuje tylko potwierdzone ceny obu dostawcow. Klikniecie oddzialu otwiera
tabele dat x przedzialow Excel: 2, 3-4, 5-7 i 8-20 dni, po 20 dat.
Komorka pokazuje rzeczywista stawke importowa wybranej klasy/kodu i najgorsza
roznice rynkowa w przedziale, nie srednia. Rozwiniecie zachowuje wszystkie
odczytane duration; rynek dla 8-20 obejmuje zebrane dlugosci z raportu (8, 11, 14). Potwierdzony brak MM
jest oddzielony od brakujacego/nieudanego odczytu. Cztery przedzialy pobieraja
jeden skoroszyt i jedna baze w Web Workerze, bez ponownego pobierania rynku. Etykiety sa polskie, identyfikatory pozostaja
niezmienione. Link HTML i link do scenariusza pozostaja przypisane do runa.

Pulpit pokazuje czas i zakres raportu oraz ostatnie poprawne pliki. Nie pobiera
calego raportu cen, dopoki uzytkownik nie otworzy cen. Szczegoly techniczne
sa zwiniete, ale aktualny blad i brak diagnostyki pozostaja widoczne.
Szczegoly scenariusza odczytuja zapis decyzji dla wybranej klasy i kodu Excel;
zmiana klasy usuwa poprzedni wynik i nie przyjmuje spoznionej odpowiedzi.
Zapisane dane komorki sa ponownie wykorzystywane w szczegolach. Przejscie
`Zobacz aktualne reguly` zachowuje klase/kod/date/duration, ale pokazuje
aktualny model lub szkic, nigdy jako historyczny powod ceny. Edycja uzywa
istniejacego edytora i ostrzega o pelnym zakresie reguly. Powrot zachowuje
wybrany oddzial i filtry. Minima, ochrona i silnik rekomendacji sa bez zmian.

`Stawki w Excelu` odczytuje raport i Excel po wybraniu filtrow.
Cena MM i konkurencji oznacza najtansza oferte w wybranym widoku skrzyn,
nie oferte konkretnej klasy. Klasa filtruje stawki Excel. Baza pochodzi
z wersji repozytorium uzytej w danym przebiegu, z kontrola SHA256; brak
zgodnosci nie jest uzupelniany dzisiejsza baza. Oba uruchomienia sa jawne.
XLSX i JSON sa analizowane w osobnym Web Workerze w przegladarce; prywatne
endpointy Cloudflare weryfikuja dostep, identyfikatory przebiegow i hashe.
Nie dekompresujemy duzych arkuszy w limicie CPU Cloudflare Free. Test UI
obejmuje 35 tys. wierszy i nie wysyla zapisow ani uruchomien scrapera.

`Dlaczego?` pokazuje zapisany arkusz Recommendations Review i dokladne
szczegoly z powiazanego hashem podsumowania, jesli istnieja. Podsumowanie
zawiera tylko pierwsze 100 zmian; zbiorczy opis pozostaje dostepny z pelnego
arkusza. Brak danych nie jest zgadywany ani przeliczany aktualnymi regulami.
Niejednoznaczne przedzialy bazy nie otrzymuja arbitralnie wybranej ceny.

`Zasady cenowe > Kalendarz` korzysta z istniejacego previewPolicy, obejmuje
dowolny miesiac i rozroznia szkic od zasad opublikowanych. Edycja otwiera
ten sam formularz co lista. Nie zmienia priorytetow, ochrony dat, wykluczen,
narzutow, generatora Excel, harmonogramu ani scrapera.

`Wydarzenia i swieta` to reczne notatki dla wybranej strefy lub wszystkich
lokalizacji. Sa widoczne w obu kalendarzach, ale nie sa regulami i nigdy
nie zmieniaja cen ani ochrony dat. Zapis jest prywatny w istniejacym Durable
Object (lokalnie w `.local`), nie w publicznym GitHubie. Wersjonowanie
blokuje nadpisanie rownoleglego zapisu. Wpis mozna edytowac, archiwizowac
i przywrocic; limit to 200 wpisow, lacznie do 96 KiB. Nie dodano integracji
z innymi brokerami ani zewnetrznego kalendarza wydarzen.

## Diagnostyka uruchomien

Widok "Ostatnie wyniki" oddziela ostatni rzeczywisty przebieg od ostatnich
poprawnych plikow Excel. Pominieta proba harmonogramu nie kasuje informacji
o bledzie poprzedniego scrapera. Gdy import jest na Pages, link z Telegrama otwiera
ceny i rynek (`?view=prices`). W pozostałych przypadkach otwiera diagnostykę
konkretnego przebiegu (`?view=results&runId=...`).

Przy blokadzie eksportu widoczne sa przyczyna, zalecany nastepny krok oraz
lokalizacja, data, klasa, przedzial, stawka i limit. Nowe diagnostyki zapisuja
rowniez pochodzenie stawki. Starsze logi pokazuja tylko zachowane przyklady,
bez zgadywania ich zrodla lub pelnej liczby. Tabela ma filtr i strony po 20 pozycji.
Zasady i potwierdzenie bazy otwieraja sie w wersji uzytej w danym przebiegu,
nie w aktualnym szkicu. Wygasly/brakujacy artefakt ma jawny komunikat.
Diagnostyka jest tylko do odczytu: nie zmienia cen, ochrony dat ani bazy.

## Tryby

- Lokalnie: wspolny szkic na tym komputerze, prywatne pliki w `.local`,
  podglad skutkow na istniejacych danych. Publikacja GitHub zawsze wylaczona.
- Cloudflare bez integracji: zabezpieczony odczyt snapshotu z chwili build,
  bez mozliwosci zapisu. Ten tryb pozostaje domyslny do aktywacji.
- Cloudflare z integracja: aktualne zasady z GitHub, prywatny wspolny szkic,
  historia, test GitHub Actions i zatwierdzenie przez zalogowanego dyrektora.
  Wymaga zatwierdzonej aktywacji opisanej w `ACTIVATION.md`.

## Obsluga

1. Sprawdz dane zrodla i pliku bazowego w widoku stanu.
2. Wybierz klasy dopuszczone do zmian lub minima dla lokalizacji, klas,
   okresu startu i wybranych przedzialow dlugosci najmu. W nowej regule wypelnij
   co najmniej jedno pasmo; puste pola "Bez zmian" nie dodaja ani nie usuwaja minimow.
3. Zapisz szkic z uzasadnieniem. Konflikt wersji wymaga odswiezenia,
   nie nadpisuje automatycznie zmian drugiej osoby.
4. Opcjonalnie uruchom podglad. Porownanie uzywa istniejacego silnika i danych cenowych,
   bez uruchamiania scrapera. Zakres dowodow i ograniczenia sa jawne.
5. Zatwierdz aktualny, poprawny szkic tej samej wersji zrodla i bazy.
   Publikacja zasad nie wymaga przeliczania wplywu.
   Zapis na `main` jest atomowy, bez force push. Nastepny run korzysta z zasad
   ze swojego checkoutu; trwajacy run nie zmienia zasad w polowie pracy.

Przywrocenie historii tworzy nowy szkic wymagajacy sprawdzenia i zatwierdzenia.
Nie cofa GitHuba ani pliku bazowego automatycznie. Historia widoczna w panelu
obejmuje ostatnie 50 zdarzen; wersje pozostaja w prywatnym magazynie.

## Granice edycji

Walidacja serwerowa edytora zasad dopuszcza tylko jawne pola zasad. Nie pozwala zmieniac
repozytorium, parytetu klas, harmonogramu ani dowolnych kluczy konfiguracji.
Baza i nowe lokalizacje maja oddzielny proces zatwierdzania opisany ponizej. Nowa macierz minimow
korzysta z `mandatoryScopedFloorsPlnDay`; zgodnosc liczenia sprawdzaja testy
JS i Python. Istniejace obowiazkowe minima i wykluczenia sa zachowane.

Zakres Excela pozostaje zgodny z konfiguracja produkcyjna: tryb `source_ranges`
zachowuje wszystkie bazowe okresy odbioru w obu plikach Excel, bez limitu 100 dni.
Zakresy sa dzielone tylko dla dat obecnych w rekomendacjach scrapera oraz na
granicach obowiazkowych minimow i ochrony dat; pozostale pozostaja zwarte.
Zmiany rynkowe obejmuja tylko daty obecne w rekomendacjach. Harmonogram scrapera
pozostaje bez zmian: 45 dni w nocy i 20 dni w dzien. Limit liczby wierszy pozostaje
wylaczony (`max_import_rows: null`). Podglad nie zmienia tej konfiguracji.
Zapis zasad nie oznacza zaimportowania nowych cen u brokera.

## Nowe lokalizacje z pliku bazowego

W widoku `Plik bazowy` wybierz XLSX i sprawdz plik. Nieznane symbole stref
pojawia sie w formularzu konfiguracji; sama kontrola nie zmienia dzialajacej bazy.
Kazdy symbol trzeba powiazac z istniejacym punktem albo nowym punktem wybranym
z wyszukiwarki DiscoverCars. Nowy punkt wymaga jawnego wyboru istniejacej tabeli
stalego narzutu. Nie ma automatycznej kalibracji ani zgadywania identyfikatorow.
Mozna tez wskazac udzial punktu w obu codziennych harmonogramach.

Po sprawdzeniu kompletnej konfiguracji panel pokazuje miasto, typ, narzuty
i lotniska referencyjne wynikajace z tego samego miasta w rejestrze. Nowe
lokalizacje stosuja ogolne zasady klas, w tym dopuszczenia i wykluczenia,
chronione terminy oraz minima rozrozniajace lotnisko/miasto. Wybor zrodla
narzutu kopiuje tylko tabele narzutu, nie lokalne minima ani wyjatki innych
oddzialow; ustawia sie je osobno w zasadach.

Zatwierdzenie zapisuje oryginalny XLSX, manifest, rejestr lokalizacji i rozszerzona
tabele narzutu w jednym commicie i jednym fast-forward `main`. Do tego momentu
dotychczasowa konfiguracja pozostaje aktywna. Niekompletny formularz, brak punktu
w DiscoverCars, usuniete dotychczasowe dane albo konflikt wersji nie publikuja
zadnej czesci zmiany. W jednym pliku mozna skonfigurowac do 12 nowych symboli.
Wyszukiwarka obsluguje konkretne punkty w Polsce, bez pozycji `all locations`.

## Pakiet cennika

Baza musi byc cennikiem pakietu `INCLUSIVE FP`: komorka A1 arkusza `Sheet1`
brzmi `Rental rates for packages: INCLUSIVE FP`. Plik innego pakietu (np.
`INCLUSIVE POA`) panel odrzuca juz przy kontroli i nie zapisuje go jako bazy.
Te sama kontrole wykonuje `tools/validate_excel_inputs.py` przed startem scrapera.

## Usuniecie klasy z lokalizacji

Nowa baza nie moze po cichu zgubic pary klasa/lokalizacja (np. `FVMD/GDLO`)
obecnej w dotychczasowej bazie. Kontrola pliku pokazuje liste takich par,
a `Ustaw jako baze` wymaga osobnego potwierdzenia, ze tych klas nie oferujemy
juz w tych lokalizacjach. Serwer zapisuje baze tylko wtedy, gdy potwierdzona
lista jest identyczna z wyliczona z pliku; inaczej zwraca dotychczasowy blad.
Usuniete pary trafiaja do manifestu (`removed_pairs`) i audytu panelu. Cala
klasa ani caly kod strefy nie moga zniknac z bazy ta droga.

## Prywatnosc i publikacja

Repozytorium `prejsik/discovercars-tool` jest publiczne. Szkice, uzasadnienia,
adresy osob i audyt pozostaja w prywatnym Durable Object. GitHub otrzymuje
tylko dwa zatwierdzone dokumenty zasad oraz anonimowe potwierdzenie publikacji.
Wejscie podgladu i artefakt wyniku sa szyfrowane AES-256-GCM; publiczne logi
nie moga zawierac tresci szkicu ani sekretow.

Worker weryfikuje podpis Cloudflare Access, issuer, audience, waznosc oraz
allowliste. Naglowek z adresem osoby nie jest dowodem tozsamosci. Kazdy zasob
przechodzi przez Worker; odpowiedzi sa prywatne i niecacheowane. Zapisy
wymagaja JSON, zgodnego Origin i `X-Panel-Request: 1`. Brak konfiguracji blokuje
dostep, nie otwiera panelu publicznie. Adresy dostepu sa sekretem serwera,
nie wpisem w publicznym `wrangler.jsonc`.

GitHub App ma dostep tylko do tego repozytorium, Contents write i Actions write.
Zapis zasad ogranicza sie do `pricing-rules.config.example.json`,
`excel-rate-update.config.example.json` i `rules-panel-publication.json`.
Zapis bazy obejmuje tylko `input/mm-cars-rental-rates-inclusive-fp.xlsx` oraz
`input/baseline-manifest.json`; przy dodawaniu lokalizacji dodatkowo tylko
`locations.config.json` i `input/broker-markup-frozen.json`.
Token instalacji i dokumenty biezacego commita sa miedzy operacjami trzymane
tylko w pamieci Durable Object, nigdy w jego magazynie. HEAD `main` jest
czytany z GitHub przy kazdej operacji, a scheduler zawsze bierze wlasny token.
Publikacja zasad wymaga zgodnosci HEAD, konfiguracji, bazy i szkicu.
Dziennik zamiaru zatwierdzenia powstaje przed zapisem GitHub, aby
utrata odpowiedzi sieciowej nie zgubila tozsamosci zatwierdzajacego.

## Harmonogram scrapera

Istniejacy Worker uruchamia workflow `discovercars-daily.yml` na `main`:
09:37 Europe/Warsaw dla 20 dni i 18:07 dla 45 dni (raport nastepnego poranka).
Cron Cloudflare wywoluje lekki handler co minute, lecz GitHub jest odpytywany
tylko przez 30 minut po kazdej z tych godzin. Strefa Europe/Warsaw uwzglednia
zmiane czasu. Harmonogram GitHuba pozostaje zapasowym wyzwalaczem.

`SCRAPER_SCHEDULE_ENABLED=true` aktywuje wywolania. Uzywane sa juz istniejace
sekrety GitHub App i ta sama instalacja ograniczona do tego repozytorium.
Nie powstaje publiczny endpoint uruchamiajacy scraper ani nowe uprawnienia.
Oddzielny obiekt koordynacyjny `prejsik/discovercars-tool:scheduler` zapisuje
zamiar przed wyslaniem zlecenia. Zadanie oczekujace nie jest duplikowane;
niejednoznaczna odpowiedz POST wymaga potwierdzenia istniejacego przebiegu.
Maksymalnie trzy proby po potwierdzonych zakonczeniach, co najmniej 5 minut
odstepu. Dopiero krok `Run scraper` potwierdza rzeczywisty start.
Brak startu przez 15 minut jest oznaczany w logach jako opoznienie.
Ostateczna blokada duplikatow pozostaje w gate workflow GitHuba.
Wywolanie z Cloudflare nie gwarantuje dostepnosci runnera GitHub.

## Lokalnie

```powershell
npm.cmd ci
npm.cmd run dev
```

Domyslnie `http://127.0.0.1:4317`. Przy zajetym porcie wybierz inny przez
`-- --port 4319`. Nie wystawiaj Vite ani katalogu `dist` przez publiczny tunel:
lokalny serwer nie ma logowania. Nie dodawaj `.local` do GitHuba.

## Wdrozenie z serwera OVH

Tylko na wyrazna prosbe. Worker dziala na prywatnym koncie Cloudflare
(`account_id` w `wrangler.jsonc`, nie zmieniaj go). Domyslne logowanie
Wranglera na serwerze jest firmowe i daje "Authentication error [code: 10000]";
w folderze `rules-panel` aktywny jest profil `panel-prywatne` (Workers zapis,
konto odczyt). Nie wdrazaj przez MCP Cloudflare.

1. Czysty `main`. Kazde wdrozenie wgrywa tez `policy-snapshot.json`, budowany z
   `pricing-rules.config.example.json`, `excel-rate-update.config.example.json`,
   `locations.config.json` i `input/baseline-manifest.json`: porownaj te pliki
   z poprzednio wdrozonym commitem, nie tylko folder `rules-panel`.
2. `npm run check:deploy`.
3. `npx wrangler deploy --strict --message "PR #... - opis"`.
4. `npx wrangler deployments status` (`deployments list` chwile po wdrozeniu
   bywa nieaktualne).
5. `npx wrangler tail --format pretty` do pliku przez ok. 80 s: cron
   `* * * * *` z wynikiem `ok` (`--format json` przez `timeout` nic nie zapisuje).

Strona jest za Cloudflare Access (bez logowania 302), wiec wygladu na produkcji
nie sprawdzisz z serwera.

Gdy profil wygasnie: `npx wrangler auth create panel-prywatne --browser=false
--scopes account:read user:read workers:write workers_scripts:write
workers_routes:write workers_tail:read`, potem `wrangler auth activate
panel-prywatne` w `rules-panel`. Link logowania przekaz uzytkownikowi przez
`request_secret` (pole `url`, `delivery: "file"`) dopiero, gdy potwierdzi, ze
jest przy przegladarce; wkleja adres `http://localhost:8976/oauth/callback?...`,
ktory wywolujesz `curl` na serwerze. Wrangler czeka na logowanie tylko 120 s:
wydluz przez `NODE_OPTIONS="--require <plik>.cjs"` z nadpisaniem `setTimeout`
dla 120000.

## Weryfikacja

```powershell
npm.cmd test
npm.cmd run test:engine
npm.cmd run test:worker
npm.cmd run test:storage
npm.cmd run test:ui
npm.cmd run test:market
npm.cmd run check:deploy
```

Testy UI wymagaja uruchomionego lokalnego Vite i Playwright z glownego projektu.
Uzywaja izolowanych profili i fixture API, nie kont zalogowanych pracownikow.
Testy silnika wymagaja Pythona z openpyxl. Test magazynu uruchamia lokalny
runtime Durable Objects i sprawdza konflikt zapisu oraz trwalosc po restarcie.
`check:deploy` jest tylko buildem i dry-runem; nie publikuje do Cloudflare.
Testy calego scrapera i Excela uruchamia sie rowniez w katalogu glownym.

Stan aktywacji i ograniczenia weryfikacji opisuje `VERIFICATION.md`.
