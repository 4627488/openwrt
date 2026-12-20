// SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"time"
)

const queue = "/tmp/acmebroker-queue"
const helper = dir + "dns-hook"

func backend(name string) string {
	if a, e := delegated(name); e != nil {
		return "waiting"
	} else if a != nil {
		return "acme-dns"
	}
	if s, e := os.Stat(helper); e == nil && s.Mode().IsRegular() && s.Mode()&0100 != 0 {
		return "hook"
	}
	if s, e := os.Stat(queue + "/heartbeat"); e == nil && time.Since(s.ModTime()) < 90*time.Second {
		return "online"
	}
	return "waiting"
}

// A local administrator may install a fixed DNS hook. Otherwise an external
// writer consumes challenges. Neither HTTP caller nor UCI selects a command.
func (b *broker) update(ctx context.Context, name, value string, remove bool) error {
	if !valid(name) || !proof.MatchString(value) {
		return errors.New("invalid challenge")
	}
	action := "present"
	if remove {
		action = "cleanup"
	}
	if a, e := delegated(name); e != nil {
		return e
	} else if a != nil {
		// acme-dns maintains a rotating TXT pair and has no delete endpoint.
		if remove {
			return nil
		}
		return a.present(ctx, value)
	}
	if backend(name) == "hook" {
		return exec.CommandContext(ctx, helper, action, "_acme-challenge."+name, value).Run()
	}
	if err := os.MkdirAll(queue, 0700); err != nil {
		return err
	}
	task, err := os.CreateTemp(queue, "req-")
	if err != nil {
		return err
	}
	p := task.Name()
	defer os.Remove(p)
	err = json.NewEncoder(task).Encode(map[string]string{"action": action, "name": name, "value": value})
	closeErr := task.Close()
	if err != nil || closeErr != nil {
		return errors.New("queue write failed")
	}
	if err = os.Rename(p, p+".json"); err != nil {
		return err
	}
	defer os.Remove(p + ".json")
	defer os.Remove(p + ".result")
	ticker := time.NewTicker(400 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if r, e := os.ReadFile(p + ".result"); e == nil {
				if string(r) == "ok" {
					return nil
				}
				return errors.New("DNS writer refused update")
			}
		}
	}
}
