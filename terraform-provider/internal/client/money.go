package client

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

var usdPattern = regexp.MustCompile(`^\d{1,7}(\.\d{1,6})?$`)

// USDPattern is the accepted shape of a dollar amount input.
const USDPattern = `^\d{1,7}(\.\d{1,6})?$`

// USDToMicros converts "12.5" to 12500000 with integer arithmetic only.
func USDToMicros(s string) (int64, error) {
	s = strings.TrimSpace(s)
	if !usdPattern.MatchString(s) {
		return 0, fmt.Errorf("%q is not a dollar amount (up to 7 digits, then up to 6 decimals, for example 1.25)", s)
	}
	whole, frac, _ := strings.Cut(s, ".")
	w, err := strconv.ParseInt(whole, 10, 64)
	if err != nil {
		return 0, err
	}
	frac = (frac + "000000")[:6]
	f, err := strconv.ParseInt(frac, 10, 64)
	if err != nil {
		return 0, err
	}
	return w*1_000_000 + f, nil
}

// ParseMicros parses the API's integer-string micros.
func ParseMicros(s string) (int64, error) {
	n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%q is not an integer micros value", s)
	}
	return n, nil
}

// MicrosToUSD formats micros as a decimal string with six places ("12.500000"), like the API's ...Usd fields.
func MicrosToUSD(m int64) string {
	sign := ""
	if m < 0 {
		sign = "-"
		m = -m
	}
	return fmt.Sprintf("%s%d.%06d", sign, m/1_000_000, m%1_000_000)
}

// MicrosToJSONNumber renders micros as a JSON number of dollars without going through a float ("12.5").
func MicrosToJSONNumber(m int64) string {
	s := MicrosToUSD(m)
	s = strings.TrimRight(s, "0")
	return strings.TrimSuffix(s, ".")
}
