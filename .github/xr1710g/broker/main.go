// SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

const dir = "/etc/acmebroker/"
const cert = "/etc/router-tls/fullchain.pem"
const key = "/etc/router-tls/key.pem"
const state = "/tmp/acmebroker.json"

type config struct {
	Type    string `json:".type"`
	Enabled string
	Listen  string
	Zone    string
	Router  string
	Proxy   string
	Renew   string
	Client  string
	Domain  string
	Digest  string
}
type snapshot struct {
	Updated int64
	Expires int64
	Backend string
	Events  []string
}
type broker struct {
	cfg     config
	clients map[string]config
	mu      sync.Mutex
	status  snapshot
	next    map[string]time.Time
	busy    chan struct{}
}

var label = regexp.MustCompile("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
var user = regexp.MustCompile("^[a-zA-Z0-9_-]{1,48}$")
var proof = regexp.MustCompile("^[A-Za-z0-9_-]{43}$")

func valid(name string) bool {
	if len(name) > 230 || !strings.Contains(name, ".") {
		return false
	}
	for _, part := range strings.Split(name, ".") {
		if !label.MatchString(part) {
			return false
		}
	}
	return true
}
func newBroker(sections map[string]config) (*broker, error) {
	c := sections["main"]
	ip := net.ParseIP(c.Listen)
	if ip == nil || ip.To4() == nil || !ip.IsPrivate() || !valid(c.Zone) || !valid(c.Router) || !strings.HasSuffix(c.Router, "."+c.Zone) {
		return nil, errors.New("invalid LAN address or domain")
	}
	b := &broker{cfg: c, clients: map[string]config{}, next: map[string]time.Time{}, busy: make(chan struct{}, 4)}
	names := map[string]bool{c.Router: true}
	for _, a := range sections {
		if a.Type != "grant" || a.Enabled != "1" {
			continue
		}
		h, e := hex.DecodeString(a.Digest)
		if e != nil || len(h) != 32 || !user.MatchString(a.Client) || !valid(a.Domain) || !strings.HasSuffix(a.Domain, "."+c.Zone) || names[a.Domain] || b.clients[a.Client].Client != "" {
			return nil, errors.New("invalid or duplicate authorization")
		}
		names[a.Domain] = true
		b.clients[a.Client] = a
	}
	return b, nil
}
func (b *broker) persist() {
	b.status.Updated = time.Now().Unix()
	b.status.Backend = backend(b.cfg.Router)
	v, _ := json.Marshal(b.status)
	f, err := os.CreateTemp("/tmp", ".acmebroker-status-")
	if err != nil {
		return
	}
	defer os.Remove(f.Name())
	_, err = f.Write(v)
	if f.Close() == nil && err == nil {
		os.Rename(f.Name(), state)
	}
}
func (b *broker) event(s string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	log.Print(s)
	b.status.Events = append([]string{time.Now().Format(time.RFC3339) + " " + s}, b.status.Events...)
	if len(b.status.Events) > 20 {
		b.status.Events = b.status.Events[:20]
	}
	b.persist()
}
func (b *broker) authorize(r *http.Request) (config, bool) {
	u, p, ok := r.BasicAuth()
	a, exists := b.clients[u]
	sum := sha256.Sum256([]byte(p))
	hash, _ := hex.DecodeString(a.Digest)
	return a, ok && exists && len(p) >= 32 && subtle.ConstantTimeCompare(sum[:], hash) == 1
}

type request struct {
	FQDN  string
	Value string
}

func (b *broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" || r.Header.Get("Origin") != "" || (r.URL.Path != "/present" && r.URL.Path != "/cleanup") {
		w.WriteHeader(404)
		return
	}
	a, ok := b.authorize(r)
	if !ok {
		w.WriteHeader(401)
		return
	}
	var q request
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048))
	dec.DisallowUnknownFields()
	if dec.Decode(&q) != nil || dec.Decode(&struct{}{}) != io.EOF || !proof.MatchString(q.Value) || !matches(a.Domain, q.FQDN) {
		w.WriteHeader(403)
		return
	}
	if r.URL.Path == "/present" {
		b.mu.Lock()
		if time.Now().Before(b.next[a.Client]) {
			b.mu.Unlock()
			w.WriteHeader(429)
			return
		}
		b.next[a.Client] = time.Now().Add(5 * time.Second)
		b.mu.Unlock()
	}
	select {
	case b.busy <- struct{}{}:
		defer func() { <-b.busy }()
	default:
		w.WriteHeader(429)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 24*time.Second)
	defer cancel()
	msg := a.Client + " " + r.URL.Path + " " + a.Domain
	if e := b.update(ctx, a.Domain, q.Value, r.URL.Path == "/cleanup"); e != nil {
		b.event(msg + " failed")
		w.WriteHeader(503)
		return
	}
	b.event(msg + " ok")
	w.Header().Set("Content-Type", "application/json")
	fmt.Fprintln(w, "{}")
}
func current() (*x509.Certificate, error) {
	pair, e := tls.LoadX509KeyPair(cert, key)
	if e != nil {
		return nil, e
	}
	return x509.ParseCertificate(pair.Certificate[0])
}
func main() {
	raw, e := exec.Command("/bin/ubus", "call", "uci", "get", `{"config":"acmebroker"}`).Output()
	if e != nil {
		log.Fatal("cannot load UCI")
	}
	var data struct{ Values map[string]config }
	if json.Unmarshal(raw, &data) != nil {
		log.Fatal("invalid UCI")
	}
	b, e := newBroker(data.Values)
	if e != nil {
		log.Fatal(e)
	}
	if b.cfg.Proxy != "" {
		if !regexp.MustCompile("^http://127[.]0[.]0[.]1:[0-9]{1,5}$").MatchString(b.cfg.Proxy) {
			log.Fatal("invalid local proxy")
		}
		os.Setenv("HTTPS_PROXY", b.cfg.Proxy)
	}
	leaf, e := current()
	if e != nil || leaf.VerifyHostname(b.cfg.Router) != nil {
		log.Fatal("router TLS identity unavailable")
	}
	if len(os.Args) > 1 {
		if os.Args[1] != "staging" {
			log.Fatal("use staging for a renewal test")
		}
		if err := b.issue(true); err != nil {
			log.Fatal(err)
		}
		fmt.Println("staging certificate verified; live files unchanged")
		return
	}
	b.status.Expires = leaf.NotAfter.Unix()
	go func() {
		for range time.Tick(30 * time.Second) {
			b.mu.Lock()
			b.persist()
			b.mu.Unlock()
		}
	}()
	b.event("started")
	if b.cfg.Renew == "1" {
		go b.renew()
	}
	srv := &http.Server{Addr: net.JoinHostPort(b.cfg.Listen, "9443"), Handler: b, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
		p, e := tls.LoadX509KeyPair(cert, key)
		return &p, e
	}}}
	log.Fatal(srv.ListenAndServeTLS("", ""))
}
