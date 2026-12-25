package aleotopup

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

const (
	secret = "test-secret"
	body   = `{"type":"topup.settled","id":"at1x","account":"acct_1","credits":100}`
	// Made by the service's own signing code; its tests check the same value.
	vector = "t=1766700000,v1=1b3c425e7618e55a886ef4fcb5065ee9c51ad8c402f6b25f8c612141537cd63a"
)

func TestVerify(t *testing.T) {
	now := time.Unix(1766700000, 0)
	if err := verify(secret, vector, []byte(body), now); err != nil {
		t.Fatal(err)
	}
	for name, err := range map[string]error{
		"wrong secret": verify("other", vector, []byte(body), now),
		"changed body": verify(secret, vector, []byte(strings.Replace(body, "100", "999", 1)), now),
		"too old":      verify(secret, vector, []byte(body), now.Add(time.Hour)),
		"new time":     verify(secret, strings.Replace(vector, "1766700000", "1766700001", 1), []byte(body), now),
		"missing":      verify(secret, "", []byte(body), now),
	} {
		if err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestWebhook(t *testing.T) {
	fail := false
	var granted []TopUp
	h := Webhook(secret, func(_ context.Context, tu TopUp) error {
		if fail {
			return errors.New("database down")
		}
		granted = append(granted, tu)
		return nil
	})
	send := func(signature string) int {
		r := httptest.NewRequest("POST", "/", strings.NewReader(body))
		r.Header.Set("X-Topup-Signature", signature)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if got := send(vector); got != 401 { // genuine but old
		t.Errorf("old signature: %d", got)
	}
	fresh := signForTest(time.Now())
	if got := send(fresh); got != 204 || len(granted) != 1 || granted[0].Credits != 100 || granted[0].Account != "acct_1" {
		t.Errorf("genuine: %d %+v", got, granted)
	}
	fail = true
	if got := send(fresh); got != 500 {
		t.Errorf("failed grant: %d", got)
	}
}

func TestProxy(t *testing.T) {
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "%s token=%s account=%s auth=%s pay=%d", r.URL.Path, r.Header.Get("X-Service-Token"),
			r.Header.Get("X-Account-Id"), r.Header.Get("Authorization"), len(r.Header.Get("Payment-Signature")))
	}))
	defer service.Close()
	target, _ := url.Parse(service.URL)
	app := httptest.NewServer(http.StripPrefix("/v1/aleo", Proxy(target, "tok", func(r *http.Request) (string, bool) {
		return "acct_1", r.Header.Get("Authorization") == "Bearer good"
	})))
	defer app.Close()

	for _, c := range []struct{ method, path, auth, want string }{
		{"POST", "/topup/pro", "Bearer good", "/topup/pro token=tok account=acct_1 auth= pay=20000"},
		{"POST", "/topup/pro", "Bearer bad", `{"error":"unauthorized"}`},
		{"POST", "/fee-authorization", "", "/fee-authorization token=tok account= auth= pay=20000"},
		{"GET", "/topup", "", "/topup token=tok account= auth= pay=20000"},
		{"GET", "/healthz", "Bearer good", "404 page not found"},
	} {
		r, _ := http.NewRequest(c.method, app.URL+"/v1/aleo"+c.path, nil)
		r.Header.Set("Authorization", c.auth)
		r.Header.Set("X-Account-Id", "acct_forged")
		r.Header.Set("X-Service-Token", "forged")
		r.Header.Set("Payment-Signature", strings.Repeat("x", 20000)) // about as big as a real payment
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.TrimSpace(readAll(res)); got != c.want {
			t.Errorf("%s %s: got %q, want %q", c.method, c.path, got, c.want)
		}
	}
}

func readAll(res *http.Response) string {
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return string(b)
}

func signForTest(at time.Time) string {
	h := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(h, "%d.%s", at.Unix(), body)
	return fmt.Sprintf("t=%d,v1=%x", at.Unix(), h.Sum(nil))
}
