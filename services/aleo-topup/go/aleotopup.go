// Package aleotopup connects a Go app to the Aleo top-up service: it forwards buyers' requests to
// the service, and receives a signed webhook for each payment that settles. It uses only the
// standard library, so you can copy this file into your app.
package aleotopup

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const signatureTolerance = 5 * time.Minute

// TopUp is a settled payment. ID is the Aleo transaction id.
type TopUp struct {
	Type    string `json:"type"`
	ID      string `json:"id"`
	Account string `json:"account"`
	Credits int64  `json:"credits"`
}

// Proxy forwards buyers' requests to the service at serviceURL. Mount it with http.StripPrefix at
// the path in the service's PUBLIC_URL. account returns the internal id of the caller's account, or
// false if the caller isn't authenticated.
func Proxy(serviceURL *url.URL, serviceToken string, account func(*http.Request) (string, bool)) http.Handler {
	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(serviceURL)
			r.Out.Header.Del("Authorization") // the service has no use for callers' API keys
			r.Out.Header.Del("Cookie")
			r.Out.Header.Set("X-Service-Token", serviceToken)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = r.Clone(r.Context())
		r.Header.Del("X-Account-Id") // never trust one sent by the caller
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/topup": // the price list
		case r.Method == http.MethodPost && r.URL.Path == "/fee-authorization": // buyers call this without an API key
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/topup/"):
			id, ok := account(r)
			if !ok || id == "" {
				http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
				return
			}
			r.Header.Set("X-Account-Id", id)
		default:
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})
}

// Webhook receives settled payments. grant must add the credits exactly once per TopUp.ID, because
// the same one can arrive more than once, and return nil if it already had. On an error the service
// sends it again later.
func Webhook(secret string, grant func(context.Context, TopUp) error) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
		if err != nil {
			http.Error(w, "unreadable body", http.StatusBadRequest)
			return
		}
		if err := verify(secret, r.Header.Get("X-Topup-Signature"), body, time.Now()); err != nil {
			http.Error(w, err.Error(), http.StatusUnauthorized)
			return
		}
		var t TopUp
		if err := json.Unmarshal(body, &t); err != nil || t.Type != "topup.settled" || t.ID == "" || t.Account == "" || t.Credits <= 0 {
			http.Error(w, "not a top-up", http.StatusBadRequest)
			return
		}
		if err := grant(r.Context(), t); err != nil {
			log.Printf("aleotopup: granting %s failed: %v", t.ID, err)
			http.Error(w, "try again", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
}

// verify checks "t=<unix seconds>,v1=<hex HMAC-SHA256 of 't.body'>", as Stripe signs webhooks.
func verify(secret, header string, body []byte, now time.Time) error {
	ts, mac, ok := strings.Cut(header, ",")
	ts, okT := strings.CutPrefix(ts, "t=")
	mac, okV := strings.CutPrefix(mac, "v1=")
	seconds, err := strconv.ParseInt(ts, 10, 64)
	if !ok || !okT || !okV || err != nil {
		return errors.New("malformed signature")
	}
	if age := now.Sub(time.Unix(seconds, 0)); age > signatureTolerance || age < -signatureTolerance {
		return errors.New("signature too old")
	}
	got, err := hex.DecodeString(mac)
	if err != nil {
		return errors.New("malformed signature")
	}
	h := hmac.New(sha256.New, []byte(secret))
	h.Write([]byte(ts + "."))
	h.Write(body)
	if !hmac.Equal(got, h.Sum(nil)) {
		return errors.New("wrong signature")
	}
	return nil
}
