// SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

func matches(name, fqdn string) bool {
	fqdn = strings.TrimSuffix(strings.ToLower(fqdn), ".")
	if fqdn == "_acme-challenge."+name {
		return true
	}
	a, e := delegated(name)
	return e == nil && a != nil && fqdn == a.Fulldomain
}

// Each root-only file contains a single acme-dns registration response plus
// an endpoint (the full HTTPS URL of /update). No parent zone credential.
type registration struct {
	Endpoint, Username, Password, Subdomain, Fulldomain string
}

func delegated(name string) (*registration, error) {
	if !valid(name) {
		return nil, errors.New("invalid name")
	}
	path := dir + name + ".json"
	info, e := os.Lstat(path)
	if errors.Is(e, os.ErrNotExist) {
		return nil, nil
	}
	if e != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("unsafe registration file")
	}
	data, e := os.ReadFile(path)
	if e != nil {
		return nil, e
	}
	var a registration
	if json.Unmarshal(data, &a) != nil {
		return nil, errors.New("invalid registration")
	}
	u, e := url.Parse(a.Endpoint)
	if e != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || a.Username == "" || a.Password == "" || !label.MatchString(a.Subdomain) || !valid(a.Fulldomain) || !strings.HasPrefix(a.Fulldomain, a.Subdomain+".") {
		return nil, errors.New("invalid registration data")
	}
	return &a, nil
}
func (a *registration) present(ctx context.Context, txt string) error {
	body, _ := json.Marshal(map[string]string{"subdomain": a.Subdomain, "txt": txt})
	r, e := http.NewRequestWithContext(ctx, "POST", a.Endpoint, bytes.NewReader(body))
	if e != nil {
		return e
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Api-User", a.Username)
	r.Header.Set("X-Api-Key", a.Password)
	cl := http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, e := cl.Do(r)
	if e != nil {
		return errors.New("acme-dns connection failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return errors.New("acme-dns update refused")
	}
	return nil
}
