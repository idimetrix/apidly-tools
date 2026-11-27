package fakeapi

import (
	"strings"
	"testing"
)

// The contract check must catch a wrong answer, or it proves nothing.
func TestCheckOpenAPICatchesDrift(t *testing.T) {
	file := SnapshotPath()
	if file == "" {
		t.Skip("OpenAPI snapshot not found")
	}
	recs := []Recorded{
		{Method: "GET", Path: "/volumes/vol_1", Status: 200, Response: []byte(`{"volume":{"id":"vol_1","name":"x","sizeGb":"ten","status":"available","hourlyPriceMicros":"1.5"}}`)},
		{Method: "GET", Path: "/servers/srv_1", Status: 418, Response: []byte(`{}`)},
		{Method: "GET", Path: "/no-such-thing", Status: 200},
		{Method: "POST", Path: "/servers", Status: 429, Response: []byte(`{"error":{"code":"rate_limited","message":"Slow down.","requestId":"r"}}`)},
		{Method: "GET", Path: "/servers/srv_1/automation", Status: 503, Scripted: true},
	}
	problems, err := CheckOpenAPI(file, recs)
	if err != nil {
		t.Fatal(err)
	}
	all := strings.Join(problems, "\n")
	for _, want := range []string{"$.volume.sizeGb has type string", "hourlyPriceMicros = \"1.5\" does not match", "status 418 is not documented", "/no-such-thing: no such path"} {
		if !strings.Contains(all, want) {
			t.Errorf("want a problem containing %q, got:\n%s", want, all)
		}
	}
	if len(problems) != 4 {
		t.Errorf("want exactly 4 problems (a documented 429 and a scripted answer pass), got %d:\n%s", len(problems), all)
	}
}

// A fresh stub's own answers, exercised end to end, stay inside the contract.
func TestStubAnswersFollowTheContract(t *testing.T) {
	file := SnapshotPath()
	if file == "" {
		t.Skip("OpenAPI snapshot not found")
	}
	f := New()
	defer f.Close()
	f.ReviewServers = true
	f.ApproveAfterPolls = 1
	f.LaunchPolls = 1
	f.VolumeReleasePolls = 1
	get := func(method, path string, body string) {
		t.Helper()
		if err := f.Do(method, path, body); err != nil {
			t.Fatal(err)
		}
	}
	get("GET", "/plans?limit=200", "")
	get("POST", "/volumes", `{"name":"data","sizeGb":100,"planId":"plan_small","shownHourlyMicros":"20000"}`)
	get("POST", "/servers", `{"label":"x","planId":"plan_small","templateId":"tpl_ubuntu","diskGb":20,"volumeId":"vol_0001"}`)
	get("GET", "/deployments/dep_0002", "")
	get("GET", "/deployments/dep_0002", "")
	get("GET", "/servers/srv_0003", "")
	get("DELETE", "/volumes/vol_0001?confirm=data", "")
	get("DELETE", "/servers/srv_0003", "")
	get("GET", "/volumes/vol_0001", "")
	get("DELETE", "/volumes/vol_0001?confirm=data", "")
	get("GET", "/volumes/vol_0001", "")
	f.SetBalance(0)
	get("POST", "/servers", `{"label":"y","planId":"plan_small","templateId":"tpl_ubuntu","diskGb":20}`)
	statuses := []int{}
	for _, r := range f.Requests() {
		statuses = append(statuses, r.Status)
	}
	want := []int{200, 201, 202, 200, 200, 200, 409, 200, 200, 200, 404, 402}
	if len(statuses) != len(want) {
		t.Fatalf("statuses %v, want %v", statuses, want)
	}
	for i := range want {
		if statuses[i] != want[i] {
			t.Fatalf("statuses %v, want %v", statuses, want)
		}
	}
	problems, err := CheckOpenAPI(file, f.Requests())
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range problems {
		t.Error(p)
	}
}
