package gateway

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/yetone/magpie/internal/provider"
)

// AIGW answers this as a 400; a remote magpie can wrap it in a 502
// response.failed. Both must recover before the agent sees the failure.
func TestResponsesMissingReasoningRecovery(t *testing.T) {
	for _, shape := range []string{"http400", "http502", "stream502", "http400bare"} {
		t.Run(shape, func(t *testing.T) {
			fresh(t)
			var mu sync.Mutex
			var inputs [][]map[string]any
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var q struct {
					Input []map[string]any `json:"input"`
				}
				json.NewDecoder(r.Body).Decode(&q)
				mu.Lock()
				inputs = append(inputs, q.Input)
				mu.Unlock()
				for _, it := range q.Input {
					if it["type"] != "reasoning" {
						continue
					}
					msg := "AIGW: Item with id 'rs_missing' not found. Items are not persisted when store is set to false."
					if shape == "stream502" {
						w.Header().Set("Content-Type", "text/event-stream")
						b, _ := json.Marshal(map[string]any{"type": "response.failed", "response": map[string]any{"id": "resp_failed", "status": "failed", "error": map[string]any{"code": "server_error", "message": msg}}})
						io.WriteString(w, "event: response.failed\ndata: "+string(b)+"\n\n")
					} else {
						w.Header().Set("Content-Type", "application/json")
						status := 400
						if shape == "http502" {
							status = 502
						}
						w.WriteHeader(status)
						json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": msg}})
					}
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				io.WriteString(w, sse(`data: {"type":"response.output_text.delta","delta":"recovered"}`, `data: {"type":"response.completed","response":{"id":"resp_ok","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":1}}}`))
			}))
			t.Cleanup(up.Close)
			if err := provider.Save(provider.Provider{ID: "relay", Name: "Relay", Key: "k", Models: []string{"gpt-5.4"}, Responses: up.URL + "/v1"}); err != nil {
				t.Fatal(err)
			}
			body := `{"model":"relay/gpt-5.4","stream":true,"store":false,"input":[{"type":"message","role":"user","content":"continue"},{"type":"reasoning","id":"rs_missing","summary":[],"encrypted_content":"sealed-old"},{"type":"function_call","id":"fc_1","call_id":"call_1","name":"shell","arguments":"{}"},{"type":"function_call_output","call_id":"call_1","output":"ok"}],"tools":[{"type":"function","name":"shell","parameters":{"type":"object"}}]}`
			if shape == "http400bare" {
				body = strings.ReplaceAll(body, `,"encrypted_content":"sealed-old"`, "")
			}
			s := New()
			for i := 0; i < 2; i++ {
				rec := codexPostTo(s, body)
				if rec.Code != 200 || !strings.Contains(rec.Body.String(), "recovered") || strings.Contains(rec.Body.String(), "not found") {
					t.Fatalf("turn %d: %d %s", i, rec.Code, rec.Body)
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if len(inputs) != 3 {
				t.Fatalf("got %d requests, want original, cleaned retry, then cleaned next turn", len(inputs))
			}
			for _, input := range inputs[1:] {
				if len(reasoningIDs(input)) != 0 {
					t.Fatalf("reasoning still sent: %v", reasoningIDs(input))
				}
				k := kinds(input)
				if k["message"] != 1 || k["function_call"] != 1 || k["function_call_output"] != 1 {
					t.Fatalf("conversation lost: %v", k)
				}
			}
		})
	}
}

func TestResponsesMissingReasoningRecoveryBounded(t *testing.T) {
	for _, tc := range []struct {
		name, id string
		want     int
	}{
		{"cleaned request refused", "rs_missing", 2},
		{"unknown reasoning id", "rs_other", 1},
		{"missing call", "fc_1", 1},
		{"missing compaction", "cmp_1", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fresh(t)
			b, _ := json.Marshal(map[string]any{"error": map[string]any{"message": "Item with id '" + tc.id + "' not found."}})
			u := &scripted{replies: []reply{{400, "application/json", string(b)}}}
			scriptedOn(t, "relay", provider.Responses, u)
			body := `{"model":"relay/m","stream":true,"store":false,"input":[{"type":"message","role":"user","content":"continue"},{"type":"reasoning","id":"rs_missing","summary":[],"encrypted_content":"sealed-old"},{"type":"function_call","id":"fc_1","call_id":"call_1","name":"shell","arguments":"{}"},{"type":"function_call_output","call_id":"call_1","output":"ok"},{"type":"compaction","id":"cmp_1","encrypted_content":"sealed-summary"}],"tools":[{"type":"function","name":"shell","parameters":{"type":"object"}}]}`
			rec := codexPostTo(New(), body)
			if rec.Code != 400 || u.n != tc.want {
				t.Fatalf("got %d asks and status %d, want %d and 400: %s", u.n, rec.Code, tc.want, rec.Body)
			}
		})
	}
}

func TestResponsesMissingReasoningKeepsOwnBeforeStrippingAll(t *testing.T) {
	fresh(t)
	var mu sync.Mutex
	var seen [][]string
	var sawCompaction []bool
	relayMode := "ok"
	backupDown := false
	relayUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Input []map[string]any `json:"input"`
		}
		json.NewDecoder(r.Body).Decode(&q)
		mu.Lock()
		mode := relayMode
		ids := reasoningIDs(q.Input)
		if mode == "missing" {
			seen = append(seen, ids)
			sawCompaction = append(sawCompaction, kinds(q.Input)["compaction"] == 1)
		}
		mu.Unlock()
		if mode == "down" {
			w.WriteHeader(http.StatusServiceUnavailable)
			io.WriteString(w, `{"error":{"message":"busy"}}`)
			return
		}
		if mode == "ok" {
			w.Header().Set("Content-Type", "text/event-stream")
			io.WriteString(w, sse(
				`data: {"type":"response.output_text.delta","delta":"ok"}`,
				`data: {"type":"response.completed","response":{"id":"resp_ok","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":1}}}`,
			))
			return
		}
		hasOther, hasOwn := false, false
		for _, id := range ids {
			if id == "rs_other" {
				hasOther = true
			}
			if id == "rs_own" {
				hasOwn = true
			}
		}
		if hasOther {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": "Item with id 'rs_other' not found."}})
			return
		}
		if hasOwn {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": "Item with id 'rs_own' not found."}})
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, sse(
			`data: {"type":"response.output_text.delta","delta":"recovered-staged"}`,
			`data: {"type":"response.completed","response":{"id":"resp_2","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":1}}}`,
		))
	}))
	t.Cleanup(relayUp.Close)
	backupUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		down := backupDown
		mu.Unlock()
		if down {
			w.WriteHeader(http.StatusServiceUnavailable)
			io.WriteString(w, `{"error":{"message":"busy"}}`)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, sse(
			`data: {"type":"response.output_text.delta","delta":"from-backup"}`,
			`data: {"type":"response.completed","response":{"id":"resp_b","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":1}}}`,
		))
	}))
	t.Cleanup(backupUp.Close)
	if err := provider.Save(provider.Provider{ID: "relay", Name: "Relay", Key: "k1", Models: []string{"gpt-5.4"}, Responses: relayUp.URL + "/v1"}); err != nil {
		t.Fatal(err)
	}
	if err := provider.Save(provider.Provider{ID: "backup", Name: "Backup", Key: "k2", Models: []string{"gpt-5.4"}, Responses: backupUp.URL + "/v1"}); err != nil {
		t.Fatal(err)
	}
	if err := provider.SaveGroup(provider.Group{Name: "G", Members: []string{"relay/gpt-5.4", "backup/gpt-5.4"}, Routing: provider.Ordered}); err != nil {
		t.Fatal(err)
	}
	s := New()
	// Turn 1: relay answers and becomes the sticky provider.
	turn1 := `{"model":"group/g","stream":true,"store":false,"prompt_cache_key":"conv-staged","input":[{"type":"message","role":"user","content":"first"}]}`
	if rec := codexPostTo(s, turn1); rec.Code != 200 {
		t.Fatalf("turn 1: %d %s", rec.Code, rec.Body)
	}
	// Turn 2: rs_own is attributed to relay, then relay fails over to backup so backup becomes sticky.
	mu.Lock()
	relayMode = "down"
	mu.Unlock()
	turn2 := `{"model":"group/g","stream":true,"store":false,"prompt_cache_key":"conv-staged","input":[{"type":"message","role":"user","content":"first"},{"type":"reasoning","id":"rs_own","summary":[],"encrypted_content":"sealed-own-relay"},{"type":"message","role":"user","content":"second"}]}`
	if rec := codexPostTo(s, turn2); rec.Code != 200 || !strings.Contains(rec.Body.String(), "from-backup") {
		t.Fatalf("turn 2: %d %s", rec.Code, rec.Body)
	}
	// Turn 3: rs_other is attributed to backup while rs_own stays relay's; backup fails back to relay.
	mu.Lock()
	backupDown = true
	relayMode = "missing"
	mu.Unlock()
	turn3 := `{"model":"group/g","stream":true,"store":false,"prompt_cache_key":"conv-staged","input":[{"type":"message","role":"user","content":"first"},{"type":"reasoning","id":"rs_own","summary":[],"encrypted_content":"sealed-own-relay"},{"type":"reasoning","id":"rs_other","summary":[],"encrypted_content":"sealed-foreign-vendor"},{"type":"compaction","id":"cmp_1","encrypted_content":"sealed-summary"},{"type":"message","role":"user","content":"third"}]}`
	rec := codexPostTo(s, turn3)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "recovered-staged") {
		t.Fatalf("turn 3: %d %s", rec.Code, rec.Body)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seen) != 3 {
		t.Fatalf("got %d asks on turn 3 (%v), want 3 (both -> own only -> none)", len(seen), seen)
	}
	if strings.Join(seen[0], ",") != "rs_own,rs_other" || strings.Join(seen[1], ",") != "rs_own" || len(seen[2]) != 0 {
		t.Fatalf("staged reasoning ids = %v, want [[rs_own rs_other] [rs_own] []]", seen)
	}
	for i, kept := range sawCompaction {
		if !kept {
			t.Fatalf("ask %d unexpectedly stripped compaction during missing reasoning recovery", i+1)
		}
	}
}
