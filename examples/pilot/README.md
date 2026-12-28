# Czy Regpick skraca przegląd aktualizacji?

Zestaw służy do pilotażu w trzech zespołach. Każdy odtwarza dziesięć zmian w swoim projekcie. Mierzymy czas od otwarcia zadania do zweryfikowania poprawnej aktualizacji. Pomiar obejmuje analizę konfliktów i ręczne poprawki.

## Próba lokalna na dwóch aplikacjach

Od wersji 0.45.0 możesz przed pilotażem przećwiczyć zmianę wersji wtyczki. Uruchom polecenia w katalogu głównym repozytorium z Node.js 24.

```bash
npm ci
npm run build
node examples/pilot/plugin-review.mjs
```

Skrypt tworzy dwie tymczasowe kopie przykładowego projektu. W obu zmienia promień z 8 na 12. Tylko w aplikacji `admin` aktualizuje też wtyczkę `acme:radius`. Porównaj wersje widoczne w wynikach `update --explain`. Skrypt sprawdza, czy poprzedni plan nadal działa w `web`, czy `admin` wymaga nowego planu i czy oba projekty po aktualizacji są zgodne z rejestrem. Na koniec usuwa kopie.

To ćwiczenie wykorzystuje dane testowe. Pomiń je przy obliczaniu wyników zespołów. W danej serii pomiarów używaj jednej wersji Regpick.

## Cofnięcie jednej zmiany agenta

Po `npm run build` uruchom z katalogu repozytorium polecenie `node examples/pilot/undo.mjs`. Potrzebujesz Gita. Opcjonalnym argumentem jest ścieżka do zaufanego pliku `bin/regpick.js` z zainstalowanej paczki.

Skrypt tworzy tymczasowe repozytoria z przyciskiem. Przed zmianą agenta jedna poprawka jest już w indeksie Git, druga tylko w pliku, a osobny plik pozostaje nieśledzony. Skrypt zapisuje plik tuż przed zmianą koloru przez agenta i tuż po niej. Następnie człowiek zmienia przycisk, a Regpick stosuje sprawdzony plan zmiany wysokości. Skrypt weryfikuje zawartość plików, oryginały w `.regpick/bases` i indeks Git.

`git merge-file -p --diff3` oblicza propozycję cofnięcia na aktualnym pliku. Wspólną podstawą jest stan **po** zmianie agenta. W osobnej kopii skrypt sprawdza wynik `git revert --no-commit` dla commitu obejmującego tylko zmianę agenta.

| Zmiana po edycji agenta | Oczekiwany wynik |
| --- | --- |
| Człowiek zmienia napis, rejestr zmienia wysokość w oddzielnym fragmencie. | Obie metody zachowują napis, wysokość i wcześniejsze poprawki. Skrypt zapisuje wynik w kopii dopiero po porównaniu go z oczekiwanym plikiem. |
| Człowiek ponownie zmienia kolor w tym samym wierszu. | Konflikt. Propozycja pozostaje w pamięci, pliki pozostają bez zmian. |
| Rejestr zmienia wysokość w wierszu tuż obok koloru. | Git także zgłasza konflikt. Różne atrybuty mogą wymagać ręcznej decyzji. |

Przywrócenie całego pliku sprzed edycji usunęłoby późniejsze zmiany. W prawdziwym pilotażu porównaj też czas i błędy przy użyciu punktów przywracania konkretnego agenta. Ten eksperyment nie mierzy ich skuteczności. Regpick nadal przechowuje oryginały z rejestru, bez historii lokalnych edycji.

## Dostępność przycisku po scaleniu

Druga próba używa Reacta, kompilatora projektu i Chromium. Po `npm run build` zainstaluj narzędzia w osobnym katalogu. W przykładzie dla Linuksa ustaw ścieżkę do zainstalowanej przeglądarki. Możesz przekazać ścieżkę do innego zaufanego `bin/regpick.js` jako drugi argument skryptu.

```bash
tools=$(mktemp -d)
npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund --save-exact \
  playwright-core@1.66.1 react@19.3.1 react-dom@19.3.1 @types/react@19.3.4 typescript@6.0.3
CHROMIUM_PATH=/usr/bin/chromium node examples/pilot/button.mjs "$tools"
```

Skrypt tworzy jednorazową aplikację z lokalnym rejestrem. Wersja lokalna zastępuje napis ikoną i zachowuje `aria-label`. Wersja z rejestru usuwa `aria-label` i zachowuje napis. Każda ma nazwę „Zapisz”. Po zastosowaniu planu z `typecheck.status: "passed"` przycisk traci nazwę. Skrypt sprawdza to w drzewie dostępności Chromium, przywraca etykietę i ponawia test. W aplikacji zachowaj asercję dla oczekiwanego działania, na przykład w Playwright Test.

```ts
await expect(page.getByRole("button", { name: "Zapisz", exact: true })).toBeVisible();
```

Na koniec skrypt celowo wpisuje `minHeight: false`. Gdy w rejestrze nie ma aktualizacji, `--typecheck` zwraca `no_changes` i pomija kompilację. Dopiero `tsc --noEmit` wykrywa błąd TS2322. Po bezpośredniej zmianie plików zawsze uruchamiaj kontrole aplikacji.

Obie próby są syntetyczne. Skrypty usuwają swoje projekty tymczasowe, a katalog narzędzi pozostaje do ponownego użycia. Pomiń te próby w wynikach zespołów.

## Przygotowanie

1. Wybierz po dziesięć historycznych zmian przed rozpoczęciem pomiaru. Uwzględnij zwykłą aktualizację, lokalne zmiany w innym i tym samym wierszu, zmianę liczby plików, zależności oraz brak oryginału.
2. Dla każdej zmiany przygotuj dwie kopie identycznego projektu, tę samą wersję rejestru i te same kryteria akceptacji. Jeśli pomaga agent, użyj tego samego modelu, zadania i uprawnień w osobnych sesjach bez wspólnej historii. Zapisz oczekiwane pliki, zależności, zmiany globalne i lokalne poprawki, które muszą przetrwać. Użyj danych testowych.
3. Przypnij te same wersje Regpick i shadcn we wszystkich zespołach. Jeśli używasz [prywatnej paczki testowej](../../website/DEVELOPMENT.md#test-a-local-archive), porównaj jej sumę SHA-256 z otrzymaną przed instalacją. Zanotuj obie wersje i rewizje. Startuj z tak samo przygotowanymi zależnościami i pamięcią podręczną. Zmierz osobno czas pierwszego wdrożenia Regpick.
4. Wygeneruj pusty formularz w wybranym prywatnym katalogu. Zastąp ścieżkę w obu poleceniach. Nie uruchamiaj ponownie pierwszego polecenia na wypełnionym pliku.

```bash
node examples/pilot/measure.mjs --template > ../regpick-pilot.json
node examples/pilot/measure.mjs ../regpick-pilot.json
```

Skrypt działa lokalnie i nie korzysta z sieci. Formularz ma wyłącznie wyniki prób. Nie wpisuj nazw zespołów, ścieżek, kodu, adresów rejestrów ani danych dostępowych. Razem z zespołami ustal zasady udostępniania podsumowania.

## Przebieg próby

- **shadcn z Gitem**. Zacznij od `shadcn add <item> --diff`. Porównaj zmianę, zachowaj własne poprawki i sprawdź wynik w Git.
- **Regpick**. Na początku wdrożenia użyj `track` z wiarygodnym oryginałem. W każdej próbie przejrzyj `update --merge --diff`. Zastosuj zaakceptowany plan lub rozwiąż konflikt ręcznie. Powtórz kontrolę.
- **W obu kopiach** sprawdź identyczny zestaw asercji, rezultat kompilacji, działanie komponentu i końcowy diff. Jeśli narzędzie bezpiecznie zatrzymuje zapis, dolicz czas dokończenia pracy ręcznie. Jeśli zespół nie może dokończyć próby, zachowaj ją jako zablokowaną. Nie zastępuj jej łatwiejszą.

Pole `first` wskazuje kolejność prób, po pięć z każdym narzędziem jako pierwszym. W miarę możliwości użyj różnych recenzentów lub oddziel próby w czasie.

## Wypełnienie formularza

Nowy formularz ma `version: 2`. Kalkulator nadal czyta wersję 1 z jednym polem `completed` dla pary, bez przypisywania blokad do narzędzi ani wyliczania brakujących poprawek. Zostaw `null` w każdym niezmierzonym polu. Wartość `0` oznacza zmierzone zero.

| Pole | Co zapisać |
| --- | --- |
| `setupSeconds` | Czas pierwszej konfiguracji i weryfikacji oryginałów w sekundach dla zespołu. |
| `returned` | Czy zespół użył Regpick ponownie przy kolejnym rzeczywistym wydaniu. Do tego czasu zostaw `null`. |
| `shadcnCompleted`, `regpickCompleted` | Osobno dla każdej metody wpisz `true` po spełnieniu kryteriów akceptacji albo `false` dla zablokowanej próby. |
| `shadcnSeconds`, `regpickSeconds` | Czas do akceptacji w pełnych sekundach, minimum jedna sekunda. |
| `shadcnRepairs`, `regpickRepairs` | Liczba ręcznych poprawek, także przed blokadą. Przed rozpoczęciem ustal jedną jednostkę, np. jedno ręczne usunięcie usterki niezależnie od liczby zmienionych wierszy. |
| `unexpectedWrites` | Liczba niezamierzonych zapisów przez Regpick, w tym zapisów podczas podglądu i utraconych lokalnych zmian. |
| `missedOperations` | Liczba wymaganych operacji, których Regpick nie zastosował ani nie zgłosił jako nieobsługiwane. |
| `suggestion` | Wynik oceny sugestii JSX. Użyj `none`, `accepted`, `edited` albo `rejected`. |

`blocked` liczy każdą zablokowaną parę raz, nawet jeśli nie udała się żadna z prób. `shadcnBlocked` i `regpickBlocked` rozdzielają blokady. `repairPairs` liczy pary z obiema liczbami poprawek. Sumy poprawek dla obu metod pojawiają się po zebraniu wszystkich 30 par.

## Ocena wpływu wydania na aplikacje

Opiekun rejestru może wypełnić tablicę `reviews`. Przed rozpoczęciem dodaj po jednym anonimowym wierszu dla każdej oczekiwanej pary aplikacji i wydania. Uwzględnij także aplikacje, których zmiana nie dotyczy. Dla dwóch aplikacji zacznij od takiego fragmentu formularza.

```json
{
  "reviews": [
    { "affected": null, "shadcn": null, "regpick": null },
    { "affected": null, "shadcn": null, "regpick": null }
  ]
}
```

W `affected` wpisz ustalony niezależnie wynik kontroli wpływu zmiany. W `shadcn` i `regpick` zaznacz, czy przegląd wskazał tę aplikację. `true` oznacza tak, `false` oznacza nie. Brakujący raport pozostaw jako `null` i zachowaj jego wiersz.

`missRatePercent` to odsetek pominiętych aplikacji wśród faktycznie dotkniętych zmianą. `falseAlarmRatePercent` to odsetek fałszywych wskazań wśród pozostałych. Kalkulator podaje odsetki osobno dla każdej metody, wyłącznie przy pełnych wynikach i niezerowym mianowniku. Wynik `reviews` ocenia jakość przeglądu oddzielnie od czasu aktualizacji. Wyjaśnij każde pominięcie przed wdrożeniem.

## Decyzja po pilotażu

Proponowany próg to spadek mediany czasu o co najmniej 30%, brak niezamierzonych zapisów i pominiętych wymaganych operacji oraz powrót przynajmniej dwóch zespołów. Spadek liczymy jako `100 × (1 − mediana Regpick / mediana shadcn)` dla wszystkich 30 ukończonych par. Pierwsze wdrożenie raportujemy oddzielnie. Taki pilotaż sprawdza użyteczność w badanych projektach. Nie dowodzi takiej samej oszczędności w innych zespołach.

W podsumowaniu pola `writeChecks` i `operationChecks` pokazują, w ilu próbach sprawdzono zapisy i wymagane operacje. Kalkulator pokazuje pierwszy wykryty problem od razu. Dopóki brakuje pomiarów, pola bez wykrytych problemów zawierają `null`. Wartość `0` pojawia się po zakończeniu wszystkich kontroli.

- `stop` oznacza niezamierzony zapis. Przerwij próbę i odtwórz problem w odizolowanej kopii.
- `review` wymaga analizy zablokowanych prób lub pominiętych operacji.
- `incomplete` oznacza brak pomiarów albo informacji o powrocie.
- `target_met` i `target_missed` dotyczą kompletu pomiarów bez blokad.

Sprawdzenie obliczeń na danych syntetycznych wykonasz przez `node examples/pilot/check.mjs`. Do oceny ryzyka przed wydaniem służy osobny [raport CI](../ci/README.md).

## Pilotaż aktualizacji istniejącego przycisku shadcn

W katalogu Regpick po `npm run build` uruchom skrypt z katalogiem zaufanej aplikacji i ścieżką do przycisku względem tego katalogu.

```bash
node examples/pilot/checkout.mjs ../app src/components/ui/button.tsx
```

Trzeci argument pozwala wskazać inny plik CLI, np. `/tmp/consumer/node_modules/regpick/bin/regpick.js`. Skrypt zakłada, że `button.tsx` zawiera `data-slot="button"` lub `data-slot='button'`, a alias UI z `components.json` prowadzi do katalogu przycisku. Ścieżki podawaj z ukośnikami `/`.

Skrypt pobiera z lokalnego commitu HEAD konfigurację shadcn, pliki tsconfig z katalogu aplikacji i moduły TypeScript z katalogu przycisku. Pomija niezapisane zmiany. Tworzy tymczasowe repozytorium i lokalny rejestr. Sprawdza odrzucenie niezgodnego oryginału, przejęcie komponentu z Git, identyczność planu w świeżym klonie, odrzucenie nieaktualnego zatwierdzenia, scalenie, konflikt i usunięcie z zachowaniem zmian. Kody 1 i 2 w logu są oczekiwane dla części prób. Sukces całego przebiegu potwierdza wiersz `PASS` i kod 0.

Skrypt usuwa tymczasowe kopie po zakończeniu. Zależności aplikacji, importy spoza skopiowanych modułów, CSS, testy i build sprawdź osobno w pełnym klonie. [Wyniki pilotażu 0.70.0](compatibility-0.70.md) opisują zakres pierwszej próby.
