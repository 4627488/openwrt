// SPDX-License-Identifier: Apache-2.0
package main

import (
	"crypto/sha256"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPolicy(t *testing.T) {
	pw := strings.Repeat("a", 43)
	configMap := map[string]config{"main": {Listen: "192.168.1.1", Zone: "home.example.org", Router: "router.home.example.org"}, "test": {Type: "grant", Enabled: "1", Client: "nas", Domain: "nas.home.example.org", Digest: fmt.Sprintf("%x", sha256.Sum256([]byte(pw)))}}
	b, err := newBroker(configMap)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "/present", nil)
	req.SetBasicAuth("nas", pw)
	if _, ok := b.authorize(req); !ok {
		t.Fatal("valid account rejected")
	}
	for _, tc := range []struct {
		pass, host string
		code       int
	}{{"invalid", "nas", 401}, {pw, "router", 403}, {pw, "other", 403}, {pw, "*.nas", 403}} {
		body := fmt.Sprintf("{\"fqdn\":\"_acme-challenge.%s.home.example.org.\",\"value\":\"%s\"}", tc.host, pw)
		r := httptest.NewRequest("POST", "/present", strings.NewReader(body))
		r.SetBasicAuth("nas", tc.pass)
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Fatalf("unexpected status %d", w.Code)
		}
	}
	for _, d := range []string{"router.home.example.org", "outside.example.org", "*.home.example.org", "foo..home.example.org", "home.example.org"} {
		a := configMap["test"]
		a.Domain = d
		configMap["test"] = a
		if _, err := newBroker(configMap); err == nil {
			t.Fatal(d)
		}
	}
}
